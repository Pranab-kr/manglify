"""Phase 0 CLI benchmark runner with strict offline/network guards and memory/VRAM profiling."""

from __future__ import annotations

import argparse
import contextlib
import ipaddress
import json
import os
import platform
import socket
import statistics
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlparse

import psutil

FEASIBILITY_DIR = Path(__file__).resolve().parent
if str(FEASIBILITY_DIR) not in sys.path:
    sys.path.insert(0, str(FEASIBILITY_DIR))

from manifests import SampleFixture, load_manifest  # noqa: E402
from prepare_weights import MissingWeightsError, verify_prepared_weights  # noqa: E402
from probe import ModelBundle, process_sample  # noqa: E402

DEFAULT_MANIFEST = FEASIBILITY_DIR / "fixtures" / "manifest.json"
LOCAL_API_KEY_ENV_VARS = ("MANGLIFY_LOCAL_API_KEY",)
CLOUD_API_KEY_ENV_VARS = (
    "MANGLIFY_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "DEEPSEEK_API_KEY",
)


class NetworkPolicyError(RuntimeError):
    """Raised when a CLI option or runtime request violates network/offline policy."""


def _is_loopback_host(host: str | None) -> bool:
    if not host:
        return False
    lowered = host.strip().lower()
    if lowered == "localhost":
        return True
    try:
        addr = ipaddress.ip_address(lowered.strip("[]"))
        return addr.is_loopback
    except ValueError:
        return False


def validate_network_policy(
    *,
    provider: str,
    offline: bool,
    endpoint: str | None,
) -> None:
    """Validate provider/offline/endpoint combination before any socket is created."""
    if offline and provider == "cloud":
        raise NetworkPolicyError(
            "Rejected --offline combined with --provider cloud before opening any socket."
        )
    if endpoint:
        parsed = urlparse(endpoint)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise NetworkPolicyError(f"Invalid endpoint URL: {endpoint!r}")
        if parsed.username or parsed.password:
            raise NetworkPolicyError("URL credentials are forbidden; provide API keys via environment variables.")
        if offline and not _is_loopback_host(parsed.hostname):
            raise NetworkPolicyError(
                f"Offline mode forbids non-loopback endpoint host {parsed.hostname!r}."
            )
        if provider == "local" and not _is_loopback_host(parsed.hostname):
            raise NetworkPolicyError(
                f"--provider local requires a loopback endpoint, got {parsed.hostname!r}."
            )
        if provider == "cloud" and parsed.scheme != "https":
            raise NetworkPolicyError(
                f"--provider cloud requires HTTPS, got {parsed.scheme!r}."
            )


def resolve_api_key(provider: str, endpoint: str | None) -> str:
    """Read optional API key strictly from environment variables (never CLI args or logs)."""
    if provider == "local":
        for env_name in LOCAL_API_KEY_ENV_VARS:
            val = os.environ.get(env_name, "").strip()
            if val:
                return val
        return ""

    for env_name in CLOUD_API_KEY_ENV_VARS:
        val = os.environ.get(env_name, "").strip()
        if val:
            return val
    if provider == "cloud" and endpoint:
        raise NetworkPolicyError(
            "Cloud provider requested without an API key in environment variables "
            f"({', '.join(CLOUD_API_KEY_ENV_VARS)})."
        )
    return ""


@contextlib.contextmanager
def enforce_offline_socket_guard(enabled: bool) -> Iterator[None]:
    """Block all non-loopback outbound socket connections during --offline runs."""
    if not enabled:
        yield
        return

    orig_create_connection = socket.create_connection
    orig_socket_connect = socket.socket.connect

    def guarded_create_connection(address: tuple[Any, ...], *args: Any, **kwargs: Any) -> Any:
        host = str(address[0]) if address else ""
        if not _is_loopback_host(host):
            raise NetworkPolicyError(f"Blocked external socket connection in --offline mode: {host!r}")
        return orig_create_connection(address, *args, **kwargs)

    def guarded_socket_connect(self: socket.socket, address: Any) -> Any:
        if self.family in (socket.AF_INET, socket.AF_INET6) and isinstance(address, tuple) and address:
            host = str(address[0])
            if not _is_loopback_host(host):
                raise NetworkPolicyError(
                    f"Blocked external socket.connect in --offline mode: {host!r}"
                )
        return orig_socket_connect(self, address)

    socket.create_connection = guarded_create_connection  # type: ignore[assignment]
    socket.socket.connect = guarded_socket_connect  # type: ignore[method-assign]
    try:
        yield
    finally:
        socket.create_connection = orig_create_connection  # type: ignore[assignment]
        socket.socket.connect = orig_socket_connect  # type: ignore[method-assign]


class VramMonitor:
    """Background nvidia-smi sampler for whole-device peak GPU memory in MiB."""

    def __init__(self, interval_s: float = 0.08) -> None:
        self.interval_s = interval_s
        self.baseline_mib: int | None = None
        self.peak_mib: int | None = None
        self.samples: list[int] = []
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    @staticmethod
    def _query_mib() -> int | None:
        try:
            proc = subprocess.run(
                ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                capture_output=True,
                text=True,
                timeout=2,
                check=False,
            )
            if proc.returncode != 0:
                return None
            first = proc.stdout.strip().splitlines()[0].strip()
            return int(first)
        except Exception:
            return None

    def __enter__(self) -> "VramMonitor":
        self.baseline_mib = self._query_mib()
        if self.baseline_mib is not None:
            self.peak_mib = self.baseline_mib
            self.samples.append(self.baseline_mib)
            self._thread = threading.Thread(target=self._loop, daemon=True)
            self._thread.start()
        return self

    def _loop(self) -> None:
        while not self._stop.wait(self.interval_s):
            val = self._query_mib()
            if val is not None:
                self.samples.append(val)
                if self.peak_mib is None or val > self.peak_mib:
                    self.peak_mib = val

    def __exit__(self, *args: Any) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=1.0)
        final = self._query_mib()
        if final is not None:
            self.samples.append(final)
            if self.peak_mib is None or final > self.peak_mib:
                self.peak_mib = final


def _peak_ram_mib() -> float:
    mi = psutil.Process().memory_info()
    peak_bytes = max(mi.rss, getattr(mi, "peak_wset", mi.rss))
    if sys.platform.startswith("linux"):
        try:
            import resource

            # On Linux, ru_maxrss is reported in KiB
            ru_maxrss_bytes = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss) * 1024
            peak_bytes = max(peak_bytes, ru_maxrss_bytes)
        except Exception:
            pass
    return round(peak_bytes / (1024 * 1024), 2)


def _current_ram_mib() -> float:
    return round(psutil.Process().memory_info().rss / (1024 * 1024), 2)


def _median_timings(runs: list[dict[str, float]]) -> dict[str, float]:
    keys = ["decode", "detect_segment", "ocr", "translate", "render", "total"]
    return {
        k: round(float(statistics.median([r[k] for r in runs])), 2)
        for k in keys
    }


def _select_samples(manifest_path: Path, sample_ids: list[str] | None) -> list[SampleFixture]:
    manifest = load_manifest(manifest_path, require_all_fixture_ids=(sample_ids is None), verify_files_exist=True)
    if not sample_ids:
        return list(manifest.samples)
    by_id = manifest.by_id()
    selected = []
    for sid in sample_ids:
        if sid not in by_id:
            raise KeyError(f"Unknown sample_id: {sid!r}")
        selected.append(by_id[sid])
    return selected


def run_benchmark(
    *,
    device: str = "cpu",
    provider: str = "local",
    offline: bool = False,
    endpoint: str | None = None,
    model: str | None = None,
    detector_kind: str = "rapidocr",
    manifest_path: Path = DEFAULT_MANIFEST,
    sample_ids: list[str] | None = None,
    warmup_runs: int = 0,
    measured_runs: int = 5,
    simulate_cuda_unavailable: bool = False,
) -> dict[str, Any]:
    """Execute Phase 0 pipeline across fixtures, measuring cold vs warm latencies and memory."""
    validate_network_policy(provider=provider, offline=offline, endpoint=endpoint)
    api_key = resolve_api_key(provider, endpoint)
    endpoint_cfg: dict[str, Any] | None = None
    if endpoint:
        endpoint_cfg = {
            "base_url": endpoint,
            "model": model or "local-model",
            "api_key": api_key,
        }

    with enforce_offline_socket_guard(offline):
        # Strictly verify prepared weights before loading any ONNX session
        verify_prepared_weights()
        samples = _select_samples(manifest_path, sample_ids)

        ram_before = _current_ram_mib()
        with VramMonitor() as vram:
            t_load0 = time.perf_counter()
            bundle = ModelBundle(
                device=device,
                simulate_cuda_unavailable=simulate_cuda_unavailable,
                detector_kind=detector_kind,
            )
            model_load_ms = round((time.perf_counter() - t_load0) * 1000.0, 2)
            ram_after_load = _current_ram_mib()

            sample_reports: dict[str, Any] = {}
            for sample in samples:
                # Cold run (first execution for this sample)
                cold_res = process_sample(sample, device, endpoint_cfg, bundle=bundle)

                for _ in range(warmup_runs):
                    process_sample(sample, device, endpoint_cfg, bundle=bundle)

                warm_timings: list[dict[str, float]] = []
                last_res = cold_res
                for _ in range(max(1, measured_runs)):
                    last_res = process_sample(sample, device, endpoint_cfg, bundle=bundle)
                    warm_timings.append(last_res["timings_ms"])

                sample_reports[sample.sample_id] = {
                    "sample_id": sample.sample_id,
                    "fixture_id": sample.fixture_id,
                    "status": last_res["status"],
                    "expected_group_count": last_res["expected_group_count"],
                    "predicted_group_count": len(last_res["logical_groups"]),
                    "grouping_error_count": last_res["grouping_error_count"],
                    "detection_metrics": last_res["detection_metrics"],
                    "mean_cer": last_res["mean_cer"],
                    "group_comparisons": last_res["group_comparisons"],
                    "translation_states": last_res["translation_states"],
                    "cold_timings_ms": cold_res["timings_ms"],
                    "warm_median_timings_ms": _median_timings(warm_timings),
                    "warm_run_count": len(warm_timings),
                    "layouts": {
                        gid: {
                            "mode": lay["mode"],
                            "font_size": lay["font_size"],
                            "line_count": len(lay["lines"]),
                        }
                        for gid, lay in last_res["layouts"].items()
                    },
                }

        return {
            "requested_device": device,
            "effective_device": bundle.accel.effective_device,
            "accelerator_fallback": bundle.accel.fallback,
            "fallback_reason": bundle.accel.reason,
            "active_providers": (
                bundle.comic_det.active_providers
                if bundle.comic_det is not None
                else bundle.rapid_det.active_providers
            ),
            "manga_ocr_providers": bundle.manga_ocr.encoder.get_providers(),
            "detector_kind": detector_kind,
            "provider_mode": provider,
            "offline": offline,
            "endpoint_origin": urlparse(endpoint).netloc if endpoint else None,
            "python_version": platform.python_version(),
            "model_load_ms": model_load_ms,
            "memory_mib": {
                "ram_before_load": ram_before,
                "ram_after_load": ram_after_load,
                "ram_peak_process": _peak_ram_mib(),
                "vram_baseline_mib": vram.baseline_mib,
                "vram_peak_device_mib": vram.peak_mib,
            },
            "samples": sample_reports,
        }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Manglify Phase 0 feasibility pipeline.")
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--provider", choices=("local", "cloud"), default="local")
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--endpoint", default=None, help="OpenAI-compatible base URL (optional).")
    parser.add_argument("--model", default=None, help="Translation model identifier.")
    parser.add_argument(
        "--detector",
        choices=("rapidocr", "comic_text_detector"),
        default="rapidocr",
    )
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--runs", type=int, default=5, help="Measured warm runs per fixture.")
    parser.add_argument("--samples", nargs="*", default=None, help="Optional subset of sample_ids.")
    parser.add_argument("--simulate-cuda-unavailable", action="store_true")
    parser.add_argument("--output-json", type=Path, default=None)
    args = parser.parse_args(argv)

    try:
        report = run_benchmark(
            device=args.device,
            provider=args.provider,
            offline=args.offline,
            endpoint=args.endpoint,
            model=args.model,
            detector_kind=args.detector,
            manifest_path=args.manifest,
            sample_ids=args.samples,
            measured_runs=args.runs,
            simulate_cuda_unavailable=args.simulate_cuda_unavailable,
        )
    except (NetworkPolicyError, MissingWeightsError, ValueError, KeyError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if args.output_json:
        args.output_json.parent.mkdir(parents=True, exist_ok=True)
        args.output_json.write_text(
            json.dumps(report, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )

    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

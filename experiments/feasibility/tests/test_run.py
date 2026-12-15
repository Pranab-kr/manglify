"""Phase 0 tests for run.py CLI policy, network blocking, secrets hygiene, and OpenAI-compatible protocol."""

from __future__ import annotations

import json
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

FEASIBILITY_DIR = Path(__file__).resolve().parent.parent
if str(FEASIBILITY_DIR) not in sys.path:
    sys.path.insert(0, str(FEASIBILITY_DIR))


def test_offline_with_cloud_rejected_before_any_socket_call(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    """--offline combined with --provider cloud must fail before touching sockets."""
    import run as runner

    socket_calls: list[Any] = []

    def spy_connect(*args: Any, **kwargs: Any) -> Any:
        socket_calls.append(args)
        raise AssertionError("Socket opened despite --offline --provider cloud!")

    class SpySocket(socket.socket):
        def connect(self, *args: Any, **kwargs: Any) -> Any:
            socket_calls.append(args)
            raise AssertionError("socket.connect called despite --offline --provider cloud!")

    monkeypatch.setattr(socket, "create_connection", spy_connect)
    monkeypatch.setattr(socket, "socket", SpySocket)

    code = runner.main(["--device", "cpu", "--provider", "cloud", "--offline"])
    assert code != 0
    assert socket_calls == []
    captured = capsys.readouterr()
    assert "offline" in (captured.err + captured.out).lower()


def test_offline_local_blocks_non_loopback_endpoint(monkeypatch: pytest.MonkeyPatch) -> None:
    """--offline --provider local must refuse external non-loopback endpoints before opening a socket."""
    import run as runner

    socket_calls: list[Any] = []
    monkeypatch.setattr(socket, "create_connection", lambda *a, **kw: socket_calls.append(a))

    code = runner.main(
        [
            "--device",
            "cpu",
            "--provider",
            "local",
            "--offline",
            "--endpoint",
            "https://api.openai.com/v1",
        ]
    )
    assert code != 0
    assert socket_calls == []


def test_openai_compatible_mock_server_preserves_ids_never_sends_pixels_or_leaks_keys(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """OpenAI-compatible /chat/completions sends only ordered dialogue lines + IDs, keeps missing IDs in original, and never leaks secrets."""
    import run as runner

    if not (FEASIBILITY_DIR / "models.json").is_file():
        pytest.skip("Prepared weights not yet downloaded")

    received_payloads: list[dict[str, Any]] = []
    received_headers: list[str] = []
    secret_sentinel = "sk-test-manglify-secret-do-not-log-9999"

    class MockHandler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length).decode("utf-8")
            received_headers.append(self.headers.get("Authorization", ""))
            payload = json.loads(raw_body)
            received_payloads.append(payload)

            # Extract requested IDs from user prompt JSON and intentionally omit the last ID to test partial preservation
            user_msg = next(m["content"] for m in payload["messages"] if m["role"] == "user")
            req_obj = json.loads(user_msg)
            lines = req_obj["lines"]
            translated_lines = [
                {"id": item["id"], "text": f"EN:{item['id']}"}
                for item in lines[:-1]  # intentionally drop last line!
            ]
            body = json.dumps(
                {
                    "id": "chatcmpl-mock",
                    "object": "chat.completion",
                    "model": payload.get("model", "mock-local"),
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": json.dumps({"lines": translated_lines}),
                            },
                            "finish_reason": "stop",
                        }
                    ],
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        monkeypatch.setenv("MANGLIFY_LOCAL_API_KEY", secret_sentinel)
        monkeypatch.setenv("OPENAI_API_KEY", "sk-cloud-must-not-go-to-local")
        result = runner.run_benchmark(
            device="cpu",
            provider="local",
            offline=True,
            endpoint=f"http://127.0.0.1:{port}/v1",
            model="mock-local",
            warmup_runs=0,
            measured_runs=1,
            sample_ids=["ZHS_PAGE"],
        )
    finally:
        server.shutdown()
        server.server_close()

    # 1 cold run + 1 measured warm run = 2 requests
    assert len(received_payloads) == 2
    for req_payload, auth_hdr in zip(received_payloads, received_headers):
        serialized_req = json.dumps(req_payload)
        assert "image_url" not in serialized_req
        assert "data:image" not in serialized_req
        assert secret_sentinel not in serialized_req
        assert auth_hdr == f"Bearer {secret_sentinel}"

    zhs_out = result["samples"]["ZHS_PAGE"]
    # Verify partial missing ID stayed preserved (marked missing/fallback) while first ID got mock translation
    line_states = zhs_out["translation_states"]
    assert any(st["status"] == "translated" for st in line_states.values())
    assert any(st["status"] == "missing" for st in line_states.values())

    captured = capsys.readouterr()
    assert secret_sentinel not in captured.out
    assert secret_sentinel not in captured.err
    assert secret_sentinel not in json.dumps(result)


def test_unavailable_cuda_falls_back_cleanly_to_cpu() -> None:
    """When CUDA is requested but unavailable, runner must fall back cleanly to CPU and record fallback."""
    import run as runner

    if not (FEASIBILITY_DIR / "models.json").is_file():
        pytest.skip("Prepared weights not yet downloaded")

    result = runner.run_benchmark(
        device="cuda",
        provider="local",
        offline=True,
        endpoint=None,
        model=None,
        warmup_runs=0,
        measured_runs=1,
        sample_ids=["ART_BLANK"],
        simulate_cuda_unavailable=True,
    )
    assert result["requested_device"] == "cuda"
    assert result["effective_device"] == "cpu"
    assert result["accelerator_fallback"] is True
    assert result["samples"]["ART_BLANK"]["status"] == "ok"


def test_cloud_requires_https_and_local_never_forwards_cloud_api_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cloud endpoints must require HTTPS and local endpoints must not reuse cloud API keys."""
    import run as runner

    socket_calls: list[Any] = []
    monkeypatch.setattr(socket, "create_connection", lambda *a, **kw: socket_calls.append(a))

    code = runner.main(
        [
            "--device",
            "cpu",
            "--provider",
            "cloud",
            "--endpoint",
            "http://api.openai.com/v1",
        ]
    )
    assert code != 0
    assert socket_calls == []

    monkeypatch.delenv("MANGLIFY_LOCAL_API_KEY", raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "sk-cloud-key-never-for-loopback")
    assert runner.resolve_api_key("local", "http://127.0.0.1:11434/v1") == ""
    assert runner.resolve_api_key("cloud", "https://api.openai.com/v1") == "sk-cloud-key-never-for-loopback"


def test_offline_socket_guard_blocks_direct_socket_connect() -> None:
    """Direct socket.socket.connect to non-loopback hosts must be blocked under --offline."""
    import run as runner

    with runner.enforce_offline_socket_guard(True):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            with pytest.raises(runner.NetworkPolicyError, match="Blocked external socket.connect"):
                sock.connect(("93.184.216.34", 443))

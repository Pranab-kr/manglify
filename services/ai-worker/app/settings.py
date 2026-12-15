"""Configuration for the Manglify AI worker service."""

from __future__ import annotations

import ipaddress
from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

WORKER_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_WEIGHTS_DIR = WORKER_ROOT / "weights"
DEFAULT_ALLOWED_ORIGINS = [
    "http://127.0.0.1",
    "http://localhost",
    "http://127.0.0.1:3000",
    "http://localhost:3000",
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "http://127.0.0.1:4173",
    "http://localhost:4173",
    "http://127.0.0.1:8000",
    "http://localhost:8000",
]


def is_loopback_host(host: str | None) -> bool:
    """Return True if host is a loopback address or localhost."""
    if not host:
        return False
    cleaned = host.strip().lower()
    if cleaned == "localhost":
        return True
    try:
        addr = ipaddress.ip_address(cleaned.strip("[]"))
        return addr.is_loopback
    except ValueError:
        return False


class WorkerSettings(BaseSettings):
    """Runtime settings for the bounded OCR worker."""

    model_config = SettingsConfigDict(
        env_prefix="MANGLIFY_WORKER_",
        extra="forbid",
    )

    host: str = "127.0.0.1"
    port: int = Field(default=8000, ge=1, le=65535)
    device: Literal["cpu", "cuda", "auto"] = "cpu"
    weights_dir: Path = DEFAULT_WEIGHTS_DIR
    registry_path: Path | None = None
    max_bytes: int = Field(default=16 * 1024 * 1024, gt=0)
    max_pixels: int = Field(default=32_000_000, gt=0)
    max_concurrent: int = Field(default=1, gt=0)
    max_queue: int = Field(default=2, ge=0)
    allowed_origins: list[str] = Field(default_factory=lambda: list(DEFAULT_ALLOWED_ORIGINS))
    auth_token: SecretStr | None = None
    offline: bool = True
    allow_runtime_downloads: bool = False
    pipeline_version: str = Field(default="2.0.0", min_length=1)
    inference_timeout_s: float = Field(default=120.0, gt=0.0)
    simulate_cuda_unavailable: bool = False
    enable_inpainting: bool = False
    inpaint_min_free_memory_mb: int = Field(default=256, ge=0)
    inpaint_max_patch_dim: int = Field(default=1600, ge=64, le=4096)

    @property
    def resolved_registry_path(self) -> Path:
        """Return model registry manifest path inside weights_dir unless overridden."""
        if self.registry_path is not None:
            return self.registry_path
        return self.weights_dir / "models.json"

    @model_validator(mode="after")
    def _validate_security_boundaries(self) -> "WorkerSettings":
        if "*" in self.allowed_origins:
            raise ValueError("Wildcard '*' is forbidden in allowed_origins; specify exact origins.")
        if self.allow_runtime_downloads:
            raise ValueError("Runtime model downloads must remain disabled; use app.prepare.")
        if not is_loopback_host(self.host):
            token = self.auth_token.get_secret_value() if self.auth_token else ""
            if not token.strip():
                raise ValueError(
                    "Non-loopback worker binding requires a non-empty pairing auth_token."
                )
        return self

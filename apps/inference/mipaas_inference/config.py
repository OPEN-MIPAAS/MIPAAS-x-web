"""
Settings, from the environment (and apps/inference/.env in development).

    INFERENCE_SERVICE_KEY    shared secret; callers send it as X-Service-Key. Without it the service
                             answers only its own machine (development).
    MIPAAS_CXR_CHECKPOINT    the CheXpert ensemble checkpoint (default <repo>/ml/chexpert_ensemble.pth)
    INFERENCE_MAX_BYTES      largest accepted upload (default 30 MB)
    INFERENCE_PRELOAD        1: load the model at start-up instead of on the first request
"""

from __future__ import annotations

import os
from pathlib import Path

PACKAGE_DIR = Path(__file__).resolve().parent
REPO_ROOT = PACKAGE_DIR.parents[2]


def _env_path(name: str, default: Path) -> Path:
    return Path(os.getenv(name) or default).expanduser().resolve()


CXR_CHECKPOINT_PATH = _env_path("MIPAAS_CXR_CHECKPOINT", REPO_ROOT / "ml" / "chexpert_ensemble.pth")
SERVICE_KEY = os.getenv("INFERENCE_SERVICE_KEY", "")
MAX_BYTES = int(os.getenv("INFERENCE_MAX_BYTES", str(30 * 1024 * 1024)))
PRELOAD = os.getenv("INFERENCE_PRELOAD", "0").lower() in ("1", "true", "yes")

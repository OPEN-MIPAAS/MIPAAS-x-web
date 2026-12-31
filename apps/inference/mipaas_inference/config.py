"""
Settings, from the environment (and apps/inference/.env in development).

    INFERENCE_SERVICE_KEY    shared secret; callers send it as X-Service-Key. Without it the service
                             answers only its own machine (development).
    MIPAAS_CXR_CHECKPOINT        the CheXpert ensemble checkpoint (default <repo>/ml/chexpert_ensemble.pth)
    MIPAAS_BRAIN_MRI_CHECKPOINT  optional Brain MRI checkpoint (default <repo>/ml/brain_mri_model.pth)
    MIPAAS_LUNG_CT_CHECKPOINT    optional Lung CT checkpoint (default <repo>/ml/lung_ct_model.pth)
    MIPAAS_CARDIAC_MRI_CHECKPOINT optional Cardiac MRI checkpoint (default <repo>/ml/cardiac_mri_model.pth)
    MIPAAS_SKIN_DERM_CHECKPOINT  optional Skin Dermoscopy checkpoint (default <repo>/ml/skin_derm_model.pth)
    MIPAAS_FOOT_THERM_CHECKPOINT optional Diabetic Foot Thermography checkpoint (default <repo>/ml/foot_therm_model.pth)
    INFERENCE_MAX_BYTES          largest accepted upload (default 30 MB)
    INFERENCE_PRELOAD            1: load the model at start-up instead of on the first request
"""

from __future__ import annotations

import os
from pathlib import Path

PACKAGE_DIR = Path(__file__).resolve().parent
REPO_ROOT = PACKAGE_DIR.parents[2]


def _env_path(name: str, default: Path) -> Path:
    return Path(os.getenv(name) or default).expanduser().resolve()


CXR_CHECKPOINT_PATH = _env_path("MIPAAS_CXR_CHECKPOINT", REPO_ROOT / "ml" / "chexpert_ensemble.pth")
BRAIN_MRI_CHECKPOINT_PATH = _env_path("MIPAAS_BRAIN_MRI_CHECKPOINT", REPO_ROOT / "ml" / "brain_mri_model.pth")
LUNG_CT_CHECKPOINT_PATH = _env_path("MIPAAS_LUNG_CT_CHECKPOINT", REPO_ROOT / "ml" / "lung_ct_model.pth")
CARDIAC_MRI_CHECKPOINT_PATH = _env_path("MIPAAS_CARDIAC_MRI_CHECKPOINT", REPO_ROOT / "ml" / "cardiac_mri_model.pth")
SKIN_DERM_CHECKPOINT_PATH = _env_path("MIPAAS_SKIN_DERM_CHECKPOINT", REPO_ROOT / "ml" / "skin_derm_model.pth")
FOOT_THERM_CHECKPOINT_PATH = _env_path("MIPAAS_FOOT_THERM_CHECKPOINT", REPO_ROOT / "ml" / "foot_therm_model.pth")
SERVICE_KEY = os.getenv("INFERENCE_SERVICE_KEY", "")
MAX_BYTES = int(os.getenv("INFERENCE_MAX_BYTES", str(30 * 1024 * 1024)))
PRELOAD = os.getenv("INFERENCE_PRELOAD", "0").lower() in ("1", "true", "yes")

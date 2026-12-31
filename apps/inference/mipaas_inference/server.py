"""
MIPAAS model service.

The API (apps/server) never runs a model itself: its worker sends the stored study here and saves
what comes back. Endpoints:

    GET  /health                              liveness and whether each model is installed
    GET  /v1/analyzers                        [{id, modality, available}]
    POST /v1/analyzers/<id>/analyze           multipart "file" -> the reading (see _reading)

Errors: 404 unknown analyser, 413 file too large, 422 unreadable image, 503 model not installed.
Anything else is a 500 the caller retries. Every call except /health needs X-Service-Key.

Run:
    python -m mipaas_inference.server                                     development (port 8300)
    gunicorn -w 1 --threads 4 -b 0.0.0.0:8300 mipaas_inference.server:app  production
"""

from __future__ import annotations

import os

# One OpenMP runtime per process: MKL (numpy) and the PyTorch wheel each ship one, and when both
# start Intel's runtime aborts the process (OMP Error #15). Sequential MKL never starts OpenMP.
# Must be set before numpy is imported.
os.environ.setdefault("MKL_THREADING_LAYER", "SEQUENTIAL")

import hmac  # noqa: E402
import importlib.util  # noqa: E402
import logging  # noqa: E402
from typing import Any  # noqa: E402

from flask import Flask, jsonify, request  # noqa: E402

from . import config  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger("mipaas.inference")

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = config.MAX_BYTES + 64 * 1024

LOOPBACK = {"127.0.0.1", "::1"}
ANALYZERS: dict[str, dict[str, str]] = {
    "chest_xray": {
        "modality": "XRAY",
        "display_name": "Chest X-ray",
        "checkpoint_attr": "CXR_CHECKPOINT_PATH",
    },
    "brain_mri": {
        "modality": "MRI",
        "display_name": "Brain MRI",
        "checkpoint_attr": "BRAIN_MRI_CHECKPOINT_PATH",
    },
    "lung_ct": {
        "modality": "CT",
        "display_name": "Lung CT",
        "checkpoint_attr": "LUNG_CT_CHECKPOINT_PATH",
    },
    "cardiac_mri": {
        "modality": "MRI",
        "display_name": "Cardiac MRI",
        "checkpoint_attr": "CARDIAC_MRI_CHECKPOINT_PATH",
    },
    "skin_dermoscopy": {
        "modality": "DERM",
        "display_name": "Skin Dermoscopy",
        "checkpoint_attr": "SKIN_DERM_CHECKPOINT_PATH",
    },
    "diabetic_foot_thermography": {
        "modality": "THERMAL",
        "display_name": "Diabetic Foot Thermography",
        "checkpoint_attr": "FOOT_THERM_CHECKPOINT_PATH",
    },
}


def analyzer_available(analyzer_id: str) -> bool:
    """Whether the analyser's checkpoint is present and runtime deps are installed (nothing is loaded)."""
    meta = ANALYZERS.get(analyzer_id)
    if meta is None:
        return False
    path = getattr(config, meta["checkpoint_attr"])
    if not (path.is_file() and path.stat().st_size >= 1000):
        return False
    if analyzer_id == "chest_xray":
        return importlib.util.find_spec("timm") is not None
    return False


def chest_xray_available() -> bool:
    """Backwards-compatible check for the chest X-ray ensemble checkpoint."""
    return analyzer_available("chest_xray")


@app.before_request
def _authorise():
    if request.path == "/health":
        return None
    if config.SERVICE_KEY:
        if hmac.compare_digest(request.headers.get("X-Service-Key", ""), config.SERVICE_KEY):
            return None
        return jsonify(error="missing or wrong X-Service-Key"), 401
    if request.remote_addr in LOOPBACK:
        return None
    return jsonify(error="set INFERENCE_SERVICE_KEY to accept calls from other machines"), 403


@app.after_request
def _headers(response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


@app.errorhandler(413)
def _too_large(_error):
    return jsonify(error="The file is too large."), 413


@app.get("/health")
def health():
    return jsonify(status="ok", models={aid: analyzer_available(aid) for aid in ANALYZERS})


@app.get("/v1/analyzers")
def analyzers():
    return jsonify(
        analyzers=[
            {
                "id": aid,
                "modality": meta["modality"],
                "display_name": meta["display_name"],
                "available": analyzer_available(aid),
            }
            for aid, meta in ANALYZERS.items()
        ],
    )


def _reading(report: dict[str, Any]) -> dict[str, Any]:
    """The reading in the shape the API stores (apps/server/src/modules/imaging/inference.client.ts)."""
    return {
        "model_name": " · ".join(x for x in (report.get("model_architecture"), report.get("model_version")) if x),
        "model_version": report.get("model_version"),
        "findings": [
            {
                "name": p.get("name"),
                "probability": p.get("probability"),
                "threshold": p.get("threshold"),
                "positive": bool(p.get("positive")),
                "description": p.get("description"),
            }
            for p in report.get("pathologies", [])
        ],
        "primary_finding": report.get("primary_diagnosis"),
        "severity": report.get("severity"),
        "clinical_summary": report.get("clinical_summary"),
        "recommended_actions": report.get("recommended_actions", []),
        "disclaimer": report.get("disclaimer"),
        "preview_png": report.get("preview_image"),
        "heatmap_png": report.get("heatmap_image"),
        "segmentation_mask_png": report.get("segmentation_mask_image"),
        "measurements": report.get("measurements") or [],
        "structured_assessment": report.get("structured_assessment"),
    }


@app.post("/v1/analyzers/<analyzer_id>/analyze")
def analyze(analyzer_id: str):
    meta = ANALYZERS.get(analyzer_id)
    if meta is None:
        return jsonify(error=f"unknown analyser '{analyzer_id}'"), 404
    upload = request.files.get("file")
    if upload is None:
        return jsonify(error="send the image as multipart field 'file'"), 400
    blob = upload.read(config.MAX_BYTES + 1)
    if len(blob) > config.MAX_BYTES:
        return jsonify(error="The file is too large."), 413
    checkpoint_path = getattr(config, meta["checkpoint_attr"])
    if not analyzer_available(analyzer_id):
        return (
            jsonify(
                error=f"The {meta['display_name']} model is not installed ({checkpoint_path.name}).",
            ),
            503,
        )

    from .chest_xray import analyze_dicom_image  # torch loads on the first reading only

    try:
        report = analyze_dicom_image(blob, upload.filename or "")
    except ValueError as exc:
        return jsonify(error=str(exc)), 422
    except RuntimeError as exc:
        logger.warning("model_unavailable error=%s", exc)
        return jsonify(error=f"The {meta['display_name']} model could not be loaded."), 503
    logger.info("analysed analyzer=%s severity=%s", analyzer_id, report.get("severity"))
    return jsonify(_reading(report))


if config.PRELOAD and chest_xray_available():
    from . import cxr_ensemble

    cxr_ensemble.get(config.CXR_CHECKPOINT_PATH)
    logger.info("model_preloaded")


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.getenv("INFERENCE_PORT", "8300")), threaded=True)

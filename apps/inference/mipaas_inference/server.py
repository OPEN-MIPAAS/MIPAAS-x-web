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
ANALYZERS = {"chest_xray": "XRAY"}


def chest_xray_available() -> bool:
    """The checkpoint is present and the architectures' library is installed (nothing is loaded)."""
    path = config.CXR_CHECKPOINT_PATH
    return path.is_file() and path.stat().st_size >= 1000 and importlib.util.find_spec("timm") is not None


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
    return jsonify(status="ok", models={"chest_xray": chest_xray_available()})


@app.get("/v1/analyzers")
def analyzers():
    return jsonify(
        analyzers=[{"id": "chest_xray", "modality": "XRAY", "available": chest_xray_available()}],
    )


def _reading(report: dict[str, Any]) -> dict[str, Any]:
    """The reading in the shape the API stores (apps/server/src/modules/imaging/inference.client.ts)."""
    return {
        "model_name": " · ".join(x for x in (report.get("model_architecture"), report.get("model_version")) if x),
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
    }


@app.post("/v1/analyzers/<analyzer_id>/analyze")
def analyze(analyzer_id: str):
    if analyzer_id not in ANALYZERS:
        return jsonify(error=f"unknown analyser '{analyzer_id}'"), 404
    upload = request.files.get("file")
    if upload is None:
        return jsonify(error="send the image as multipart field 'file'"), 400
    blob = upload.read(config.MAX_BYTES + 1)
    if len(blob) > config.MAX_BYTES:
        return jsonify(error="The file is too large."), 413
    if not chest_xray_available():
        return jsonify(error=f"The chest X-ray model is not installed ({config.CXR_CHECKPOINT_PATH.name})."), 503

    from .chest_xray import analyze_dicom_image  # torch loads on the first reading only

    try:
        report = analyze_dicom_image(blob, upload.filename or "")
    except ValueError as exc:
        return jsonify(error=str(exc)), 422
    except RuntimeError as exc:
        logger.warning("model_unavailable error=%s", exc)
        return jsonify(error="The chest X-ray model could not be loaded."), 503
    logger.info("analysed analyzer=%s severity=%s", analyzer_id, report.get("severity"))
    return jsonify(_reading(report))


if config.PRELOAD and chest_xray_available():
    from . import cxr_ensemble

    cxr_ensemble.get(config.CXR_CHECKPOINT_PATH)
    logger.info("model_preloaded")


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.getenv("INFERENCE_PORT", "8300")), threaded=True)

# MIPAAS model service

Runs the imaging models behind an authenticated HTTP API. The server's worker sends it each stored study
and saves the reading; nothing else calls it, and in production it sits on a network with no route out.

| Endpoint                                   | Does                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------- |
| `GET /health`                              | liveness (no key needed)                                             |
| `GET /v1/analyzers`                        | each analyser and whether its model is installed                     |
| `POST /v1/analyzers/<id>/analyze`          | multipart `file` → the reading: findings, severity, preview and attention map |

Every call except `/health` needs `X-Service-Key: INFERENCE_SERVICE_KEY` (without the variable, only
calls from this machine are accepted). The chest X-ray model is described in
[docs/ai/chest-xray-model.md](../../docs/ai/chest-xray-model.md).

## Run (from apps/inference)

```bash
python -m venv .venv && .venv/Scripts/activate      # Linux and macOS: source .venv/bin/activate
pip install --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.txt pytest
cp .env.example .env
python -m mipaas_inference.server                   # http://127.0.0.1:8300
pytest -q                                           # the model test is skipped without the checkpoint
```

## Settings

| Variable                | Default                              | Meaning                                         |
| ----------------------- | ------------------------------------ | ----------------------------------------------- |
| `INFERENCE_SERVICE_KEY` | none                                 | shared secret, the same value on the server     |
| `MIPAAS_CXR_CHECKPOINT` | `<repository>/ml/chexpert_ensemble.pth` | the CheXpert ensemble checkpoint             |
| `INFERENCE_MAX_BYTES`   | 30 MB                                | largest accepted upload                         |
| `INFERENCE_PRELOAD`     | `0`                                  | `1` loads the model at start-up                 |
| `INFERENCE_PORT`        | `8300`                               | port                                            |
| `INFERENCE_WORKERS`     | `1`                                  | gunicorn workers in the Docker image; each holds a copy of the model (about 1.5 GB) |

`mipaas_inference/cxr_ensemble.py` must stay byte-identical to `apps/agents/XAI/ensemble.py`; a test in
the agents app fails if they differ.

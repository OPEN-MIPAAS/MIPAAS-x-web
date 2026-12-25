# MIPAAS model service. Build context: apps/inference
#   docker build -t mipaas-inference apps/inference
# Mount the trained checkpoints read-only at /ml (MIPAAS_CXR_CHECKPOINT points inside it).
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DEFAULT_TIMEOUT=120 \
    INFERENCE_PORT=8300 \
    MIPAAS_CXR_CHECKPOINT=/ml/chexpert_ensemble.pth \
    MKL_THREADING_LAYER=SEQUENTIAL

RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 mipaas

WORKDIR /srv/inference
COPY requirements.txt .
RUN pip install --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.txt

COPY --chown=mipaas:mipaas mipaas_inference ./mipaas_inference

USER mipaas
EXPOSE 8300
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${INFERENCE_PORT}/health" || exit 1
# Each worker holds its own copy of the model (about 1.5 GB): scale with threads first, then replicas.
CMD ["sh", "-c", "exec gunicorn --bind 0.0.0.0:${INFERENCE_PORT} --workers ${INFERENCE_WORKERS:-1} --threads 4 --timeout 300 --access-logfile - --error-logfile - mipaas_inference.server:app"]

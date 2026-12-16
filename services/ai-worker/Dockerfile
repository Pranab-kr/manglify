FROM python:3.11-slim-bookworm

ARG DEVICE_PROFILE=cpu

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy \
    MANGLIFY_WORKER_HOST=127.0.0.1 \
    MANGLIFY_WORKER_PORT=8000 \
    MANGLIFY_WORKER_DEVICE=${DEVICE_PROFILE} \
    MANGLIFY_WORKER_WEIGHTS_DIR=/app/weights \
    MANGLIFY_WORKER_OFFLINE=true \
    MANGLIFY_WORKER_ALLOW_RUNTIME_DOWNLOADS=false \
    MANGLIFY_WORKER_MAX_BYTES=16777216 \
    MANGLIFY_WORKER_MAX_PIXELS=32000000 \
    MANGLIFY_WORKER_MAX_CONCURRENT=1 \
    MANGLIFY_WORKER_MAX_QUEUE=2 \
    MANGLIFY_WORKER_ENABLE_INPAINTING=false

WORKDIR /app

# Minimal native libraries needed by headless OpenCV and ONNX Runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
      libglib2.0-0 \
      libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir uv==0.13.15

COPY pyproject.toml uv.lock ./

RUN if [ "$DEVICE_PROFILE" = "gpu" ] || [ "$DEVICE_PROFILE" = "cuda" ]; then \
      uv sync --frozen --no-dev --no-group cpu --group gpu --no-install-project; \
    else \
      uv sync --frozen --no-dev --no-install-project; \
    fi

COPY app ./app

RUN groupadd --gid 10001 manglify \
    && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin manglify \
    && mkdir -p /app/weights \
    && chown -R manglify:manglify /app

ENV PATH="/app/.venv/bin:${PATH}"

USER manglify

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["python", "-c", "import os, sys, urllib.request; tok = os.environ.get('MANGLIFY_WORKER_AUTH_TOKEN', '').strip(); req = urllib.request.Request('http://127.0.0.1:8000/health', headers={'Authorization': f'Bearer {tok}'} if tok else {}); resp = urllib.request.urlopen(req, timeout=4); sys.exit(0 if resp.status == 200 else 1)"]

CMD ["sh", "-c", "exec uvicorn app.main:app --host \"${MANGLIFY_WORKER_HOST}\" --port \"${MANGLIFY_WORKER_PORT}\" --no-access-log"]

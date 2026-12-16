# Manglify Self-Hosting & Production Deployment Guide

This guide covers running Manglify's bounded Python OCR worker (`services/ai-worker`) natively with `uv` on Linux or Windows, deploying with Docker Compose, configuring a non-buffering reverse proxy, deploying the Next.js web reader (`apps/web`) without client secrets, and performing upgrades, rollbacks, recovery, and cleanup.

---

## 1. Security & Privacy Preconditions

- **Zero provider keys on servers**: Neither `@manglify/web` nor `services/ai-worker` holds OpenAI/OpenRouter/DeepSeek/Gemini credentials. Translation credentials stay in the user's browser memory (or explicitly opted-in browser storage).
- **Loopback default vs authenticated paired mode**:
  - When binding directly on loopback (`127.0.0.1`), `services/ai-worker` rejects non-loopback client IPs and `X-Forwarded-For`/`Forwarded`/`X-Real-IP` headers (`403 forbidden`).
  - Whenever binding `MANGLIFY_WORKER_HOST=0.0.0.0` (including inside Docker Compose bridge port-forwarding or remote pairing), `WorkerSettings` **requires** a non-empty `MANGLIFY_WORKER_AUTH_TOKEN`.
- **Reverse-proxy anti-buffering rule**: Hosted HTTP/TLS ingress (Nginx, Caddy, Envoy, cloud load balancers) **MUST disable temporary disk request-body buffering and body logging before any memory-only image handling claim is made.**
- **Resource bounds**: Default worker limits are `16 MiB` compressed body (`MANGLIFY_WORKER_MAX_BYTES=16777216`), `32 MP` decoded pixels (`MANGLIFY_WORKER_MAX_PIXELS=32000000`), `1` concurrent job (`MANGLIFY_WORKER_MAX_CONCURRENT=1`), and `2` queued jobs (`MANGLIFY_WORKER_MAX_QUEUE=2`). Offline mode (`MANGLIFY_WORKER_OFFLINE=true`, `MANGLIFY_WORKER_ALLOW_RUNTIME_DOWNLOADS=false`) disables runtime weight downloads.

---

## 2. Native Setup with `uv` (Linux x86_64 & Windows x64)

### Prerequisites
- Python `3.11.x` and `uv` (`0.13.15` or compatible locked runner)

### 2.1 Install Locked CPU Dependencies & Prepare Weights
From the repository root:

```bash
# 1. Sync locked CPU dependencies (no runtime downloads during service startup)
uv sync --project services/ai-worker --locked

# 2. Download & SHA-256 verify the 5 pinned Apache-2.0 OCR models into services/ai-worker/weights/
uv run --directory services/ai-worker python -m app.prepare

# 3. Verify offline weights (optional sanity check; makes zero network requests)
uv run --directory services/ai-worker python -m app.prepare --offline
```

### 2.2 Start the Loopback Worker
Linux / macOS / Bash:
```bash
uv run --directory services/ai-worker uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

Windows PowerShell:
```powershell
uv run --directory services/ai-worker uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

### 2.3 Verify Native Worker Health & Synthetic OCR
```bash
curl -sS http://127.0.0.1:8000/health
```
Submit a synthetic fixture (zero private artwork):
```bash
curl -sS -X POST "http://127.0.0.1:8000/api/v1/ocr?sourceLang=ja&readingDirection=rtl&cleaning=solid" \
  -H "Content-Type: image/png" \
  --data-binary "@experiments/feasibility/fixtures/images/ja_page.png"
```
Expected: HTTP `200` with `version: 1`, `detectedLanguage: "ja"`, and `bubbles` matching the synthetic page.

---

## 3. Docker Compose Self-Hosting (`compose.yaml`)

`services/ai-worker/Dockerfile` builds from pinned `pyproject.toml` + `uv.lock`, runs as non-root user `manglify` (UID `10001`), sets `MANGLIFY_WORKER_OFFLINE=true` and `MANGLIFY_WORKER_ALLOW_RUNTIME_DOWNLOADS=false`, and runs `uvicorn` with `--no-access-log`. `compose.yaml` binds the published host port strictly to `127.0.0.1:8000:8000`, mounts `./services/ai-worker/weights` read-only (`:ro`), sets `read_only: true` on the container root filesystem, and mounts only a `noexec,nosuid,nodev` `tmpfs` at `/tmp`.

### 3.1 Prepare Weights and Token
```bash
# Ensure weights are verified on the host before starting the container
uv run --directory services/ai-worker python -m app.prepare

# Generate a strong pairing token (required because container listens on 0.0.0.0 behind 127.0.0.1:8000)
export MANGLIFY_WORKER_AUTH_TOKEN="$(openssl rand -hex 24)"
```

### 3.2 Build, Start, and Smoke-Check CPU Service
```bash
docker compose config
docker compose up --build -d ai-worker

# Verify unauthorized request is rejected (401)
curl -i http://127.0.0.1:8000/health

# Verify authenticated /health returns 200 with valid v1 schema
curl -sS -H "Authorization: Bearer ${MANGLIFY_WORKER_AUTH_TOKEN}" http://127.0.0.1:8000/health

# Submit synthetic Phase 0 PNG
curl -sS -X POST "http://127.0.0.1:8000/api/v1/ocr?sourceLang=ja&readingDirection=rtl&cleaning=solid" \
  -H "Authorization: Bearer ${MANGLIFY_WORKER_AUTH_TOKEN}" \
  -H "Content-Type: image/png" \
  --data-binary "@experiments/feasibility/fixtures/images/ja_page.png"
```

### 3.3 Optional Linux NVIDIA GPU Profile (`ai-worker-gpu`)
- **Qualification scope**: Qualified on Linux x86_64 with NVIDIA Container Toolkit against the **RTX 2050 4 GB VRAM** reference profile (`1,613 MiB` peak VRAM on Phase 0 `onnxruntime-gpu==1.26.0`). Keep `MANGLIFY_WORKER_MAX_CONCURRENT=1`, `MANGLIFY_WORKER_MAX_QUEUE=2`, and `MANGLIFY_WORKER_ENABLE_INPAINTING=false` (default) to stay within the 4 GB VRAM budget.
- **Keep external GPU hosting optional**: Do not expose an external/shared GPU worker publicly until retention controls, TLS ingress non-buffering, per-user authentication, and rate limits have been verified on that host.

```bash
# Requires Linux host with NVIDIA Container Toolkit installed
docker compose --profile gpu up --build -d ai-worker-gpu
```

---

## 4. Reverse-Proxy Configuration (Memory-Only Ingress)

If you terminate TLS in front of `ai-worker` (for example, `https://ocr.example.internal` or Tailscale Serve), configure the proxy so it **never** spools request bodies to disk or logs payloads/headers.

### Nginx Example (Non-Buffering)
```nginx
server {
    listen 443 ssl http2;
    server_name ocr.example.internal;

    # TLS certificates omitted; enforce modern TLS 1.2/1.3

    # Match worker 16 MiB cap; reject larger payloads early
    client_max_body_size 16m;

    # CRITICAL: Disable disk buffering for incoming manga images
    proxy_request_buffering off;
    proxy_buffering off;

    # Do not write request bodies or query strings to access logs
    access_log off;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        # Note: Do NOT forward X-Forwarded-For unless worker auth_token is enabled;
        # worker rejects proxy headers in unauthenticated loopback mode.
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }
}
```

### Origin Allowlist (`MANGLIFY_WORKER_ALLOWED_ORIGINS`)
When serving browsers from a custom web reader origin (e.g., `https://reader.example.internal`), explicitly set the JSON allowlist (never `*`):
```bash
export MANGLIFY_WORKER_ALLOWED_ORIGINS='["https://reader.example.internal","http://127.0.0.1:3000"]'
```

---

## 5. Production Web Deployment (`@manglify/web`)

`@manglify/web` runs 100% of archive unpacking, image decoding, OCR dispatch, translation calls, IndexedDB storage, and Canvas export inside the user's browser.

### 5.1 Build & Zero-Secret Verification
```bash
pnpm install --frozen-lockfile
pnpm build
pnpm release:verify
```
`pnpm release:verify` audits every JS/CSS file under `apps/web/.next/static/` to ensure zero provider API keys, zero local `.env` secrets, and zero external font CDN URLs (`fonts.googleapis.com` / `fonts.gstatic.com`) are bundled.

Optionally run the containerized Next.js standalone UI (`http://127.0.0.1:3000`, zero provider secrets):
```bash
docker compose --profile web up --build -d web
```

### 5.2 Content Security Policy (CSP), Mixed Content & Destination Policy
- **Mixed content rule**: If `@manglify/web` is hosted over `https://`, browsers block `fetch()` calls to plain `http://127.0.0.1` or `http://localhost` (or LAN `http://192.168.x.x`) depending on browser security rules. Never instruct users to disable browser mixed-content protections. Instead:
  1. Serve the OCR worker / local LLM over HTTPS via a local/Tailscale TLS proxy (`https://...`), **or**
  2. Pair with the Manglify MV3 browser extension (background service worker reaches approved local/paired endpoints), **or**
  3. Run `@manglify/web` locally over `http://127.0.0.1:3000` alongside the local worker.
- **Recommended CSP headers** for static/standalone web hosting (adjust `connect-src` only to match permitted local/HTTPS endpoints, or allow `https:` + `http://127.0.0.1:*` + `http://localhost:*`):
  - `default-src 'self'`
  - `script-src 'self'` (Next.js runtime hashes/nonces if required by host)
  - `style-src 'self' 'unsafe-inline'`
  - `img-src 'self' blob: data:` (local object URLs and exported images only)
  - `font-src 'self' data:` (bundled `@fontsource/comic-neue`; zero external font CDNs)
  - `object-src 'none'; base-uri 'self'; frame-ancestors 'none'`

---

## 6. Upgrades, Cache Migration, Rollback & Deletion

### 6.1 Upgrade Procedure
1. Pull the target release tag/commit and verify lockfile integrity:
   ```bash
   pnpm install --frozen-lockfile
   uv sync --project services/ai-worker --locked
   uv run --directory services/ai-worker python -m app.prepare
   ```
2. Rebuild and restart services cleanly:
   ```bash
   docker compose build ai-worker
   docker compose up -d ai-worker
   ```
3. **IndexedDB schema & cache migration behavior**:
   - Browser caches (`manglify-web-store`, `manglify-extension-store`) store versioned keys using `pipelineVersion` (currently `"2.0.0"`), request digests, and `v1` schemas with a 30-day TTL and 50 MiB LRU cap.
   - Upgrading `pipelineVersion` or model specs automatically misses stale OCR keys without corrupting saved `source_edits` manifests (`manglify-web-workspace`), which re-attach by SHA-256 image digest.
   - If a future `WebWorkspaceDatabase` version bumps IndexedDB `version > 1`, migrate existing object stores inside `onupgradeneeded` without dropping user glossaries or `source_edits`.

### 6.2 Rollback Procedure
1. Check out the previous known-good release commit/tag and rebuild containers from its locked `pnpm-lock.yaml` / `uv.lock`:
   ```bash
   docker compose down
   git checkout <previous-release-tag>
   uv run --directory services/ai-worker python -m app.prepare --offline
   docker compose up --build -d ai-worker
   ```
2. On clients, no server-side schema downgrade is needed because `services/ai-worker` holds zero persistent request state. If cache entries from a newer `pipelineVersion` exist in the browser, click **Clear Cache** on `/privacy` or Extension Options (preserving edits and glossaries).

### 6.3 Recovery & Full Cleanup / Deletion
- **Stuck / overloaded worker (`429 queue_full` or hung request)**:
  - Clients honor `AbortController` cancellation on page switch/cancel and trigger worker disconnect cleanup (`499`).
  - Restarting the worker cleanly drops any in-memory inference state with zero orphaned temp files:
    ```bash
    docker compose restart ai-worker
    ```
- **Credential rotation**:
  - Generate a new `MANGLIFY_WORKER_AUTH_TOKEN`, restart `ai-worker`, and update the token in Web `/settings` or Extension Options.
- **Complete host & client deletion**:
  - Stop and remove containers (`docker compose down --remove-orphans --volumes`), optionally delete `services/ai-worker/weights/` and `.release-output/`, and in the browser click **Clear All Local Data** in `/privacy` or Extension Options (and clear browser site storage / uninstall the extension).

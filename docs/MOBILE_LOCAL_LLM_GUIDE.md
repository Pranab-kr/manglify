# Mobile Local LLM & Paired PC Guide (Firefox Android)

This guide explains how to connect **Manglify on Firefox Android (`142.0+`)** to your own desktop/laptop PC running the Python OCR worker (`services/ai-worker`) and a local OpenAI-compatible LLM (such as Ollama or LM Studio) over an authenticated, encrypted private network.

> [!IMPORTANT]
> **`localhost` / `127.0.0.1` on your phone refers to the phone itself — NOT your PC.**
> A phone cannot reach your PC at `http://127.0.0.1:8000` or `http://localhost:11434`. Manglify's `local-only` network mode intentionally blocks non-loopback addresses. To use your PC from Android, switch Manglify to **`paired`** mode over an authenticated **HTTPS** private-network route.

---

## 1. Security Requirements for Paired Mode

Manglify enforces these rules in `packages/shared` and `apps/extension`:
1. **Encrypted HTTPS transport required**: Non-loopback paired origins MUST use `https://` (`http://192.168.x.x` on a LAN is rejected for paired routes).
2. **Private encrypted tunnel**: Use **Tailscale** (with **Tailscale Serve** for automatic HTTPS) or **WireGuard** with an internal TLS reverse proxy (`Caddy` / `Nginx`). Never expose unauthenticated OCR or LLM ports directly to the public internet.
3. **Authentication required on both services**:
   - The OCR worker refuses non-loopback binding unless `MANGLIFY_WORKER_AUTH_TOKEN` is configured and non-empty.
   - Local LLM servers like Ollama (`11434`) and LM Studio (`1234`) do not enforce Bearer authentication by default. **Always place a Bearer-token-checking reverse proxy in front of them before exposing them over Tailscale/WireGuard.**
4. **Restricted CORS origins (`MANGLIFY_WORKER_ALLOWED_ORIGINS`)**: Do NOT use wildcard `*`. Restrict `MANGLIFY_WORKER_ALLOWED_ORIGINS` strictly to your authorized origins (if using `@manglify/web` on HTTPS, list that exact origin; extension background fetches do not require wildcard web CORS).

---

## 2. PC Setup (Windows / Linux)

### 2.1 Start Authenticated OCR Worker on Loopback
First prepare the 5 SHA-256 verified weights (`uv run --directory services/ai-worker python -m app.prepare`), then generate strong secrets (never commit or share tokens):

```bash
export MANGLIFY_WORKER_AUTH_TOKEN="$(openssl rand -hex 24)"
export MANGLIFY_LLM_AUTH_TOKEN="$(openssl rand -hex 24)"
```

Run the OCR worker bound strictly to PC loopback while requiring the pairing token:
```bash
MANGLIFY_WORKER_HOST=127.0.0.1 \
MANGLIFY_WORKER_PORT=8000 \
MANGLIFY_WORKER_AUTH_TOKEN="${MANGLIFY_WORKER_AUTH_TOKEN}" \
MANGLIFY_WORKER_ALLOWED_ORIGINS='["http://127.0.0.1:3000"]' \
uv run --directory services/ai-worker uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

### 2.2 Front Local LLM with Authenticated Loopback Proxy (Example: Caddy)
Keep Ollama (`http://127.0.0.1:11434`) or LM Studio (`http://127.0.0.1:1234`) bound strictly to `127.0.0.1`, and expose them only behind an authenticated HTTPS proxy or Tailscale Serve.

Example `Caddyfile` routing `/api/v1/ocr` and `/health` to the OCR worker, and `/llm/*` (with Bearer check) to local Ollama:
```caddyfile
:8443 {
    tls internal

    @ocr path /health /api/v1/ocr
    handle @ocr {
        reverse_proxy 127.0.0.1:8000 {
            flush_interval -1
        }
    }

    @llm path /llm/*
    handle @llm {
        @unauth not header Authorization "Bearer {$MANGLIFY_LLM_AUTH_TOKEN}"
        respond @unauth 401

        uri strip_prefix /llm
        reverse_proxy 127.0.0.1:11434
    }
}
```
Or with **Tailscale Serve** (using your tailnet's trusted HTTPS certificate `https://<pc-name>.<tailnet>.ts.net`):
- Proxy `/` -> `http://127.0.0.1:8443` (or mount `/api/v1/ocr` + `/health` to `127.0.0.1:8000` and `/llm` to an auth-enforcing local proxy in front of `127.0.0.1:11434`).
- Remember to disable disk request-body buffering and access/body logging on any proxy handling OCR images.

---

## 3. Firefox Android Pairing Steps

1. Install and connect **Tailscale** (or **WireGuard**) on both your PC and Android phone.
2. Open the **Manglify Extension Options** page in Firefox Android (`142.0+`).
3. Under **1. Network Policy**, select **Paired**.
4. Under **2. OCR Worker & Paired PC Connection**:
   - **OCR Worker Base URL**: `https://<pc-name>.<tailnet>.ts.net` (or your HTTPS WireGuard endpoint, e.g. `https://pc-pair.tail.ts.net:8443`)
   - **Route**: `Paired PC (Authenticated HTTPS)`
   - Click **Request Browser Host Permission** and grant permission in Firefox Android for that origin.
   - Check **Grant pixel transmission consent to OCR worker origin**.
   - Enter the paired origin under **Paired Phone-to-PC Authentication** (e.g. `https://pc-pair.tail.ts.net:8443`), enter a device label (e.g. `Home PC`), and click **Approve Paired Origin**.
   - Paste `MANGLIFY_WORKER_AUTH_TOKEN` and click **Bind Token to Worker Origin**.
   - Click **Test Worker /health** and confirm `version: 1` returns.
5. Under **3. AI Translation Provider**:
   - Select **Custom OpenAI-compatible** (or Ollama/LM Studio preset) and set **Route** to **Paired PC**.
   - Set **Base URL** to your authenticated HTTPS LLM proxy path (e.g., `https://pc-pair.tail.ts.net:8443/llm/v1`).
   - Paste `MANGLIFY_LLM_AUTH_TOKEN` and click **Bind Key**.
   - Check **Grant dialogue consent to selected provider origin**, click **Save Provider**, then **Preview Connection Test** -> **Send Test Probe**.
6. Remember-on-device credentials are **off by default** (memory-only). Keep them memory-only unless you accept unencrypted local extension storage risk on your phone.

---

## 4. Loss-of-Connectivity Recovery

If Wi-Fi drops, your PC sleeps, or the Tailscale/WireGuard tunnel disconnects mid-chapter:
1. **Safe failure behavior**: In-flight OCR/LLM calls abort/fail cleanly (`network` / `unavailable` status), **original artwork remains visible**, zero failed responses are written to cache, and manual English edits remain intact.
2. **Do not auto-switch to cloud**: `paired` mode strictly blocks cloud endpoints even on retry or failure.
3. **Reconnect steps**:
   - Restore Tailscale / WireGuard connectivity on phone and PC.
   - Verify the PC worker is running and run **Test Worker /health** in Extension Options if unsure.
   - Tap **Retry** on the failed region or re-run **Translate Page** from the extension drawer or popup (or tap **Retry Interrupted Job** if Firefox Android suspended the background script).

---

## 5. Pairing Removal & Revocation

To permanently disconnect a paired device or rotate compromised tokens:

### On Firefox Android (Client Side)
1. Open **Manglify Extension Options** -> **2. OCR Worker & Paired PC Connection**.
2. Locate the paired origin entry and click **Revoke Pairing**.
   - This immediately marks the pairing revoked, deletes the bound worker bearer token for that origin, clears bound paired provider API keys, and revokes paired provider consent so subsequent fetches are blocked before leaving the device.
3. (Optional) Under **5. Privacy, Cache & Sanitized Transfer**, click **Clear Credentials** (or **Clear All Local Data**) and switch Network Policy back to **Local-only**.
4. In Firefox Android's Add-on settings, revoke optional site/host permissions if no longer needed.

### On the Paired PC (Server Side)
1. Stop the OCR worker and local LLM reverse proxy (or `tailscale serve reset`).
2. Rotate or unset `MANGLIFY_WORKER_AUTH_TOKEN` and `MANGLIFY_LLM_AUTH_TOKEN` so the old phone token can never authenticate again.

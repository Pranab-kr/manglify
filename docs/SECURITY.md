# Security design and checks

These are implementation requirements. Verify them with synthetic requests and the [test matrix](TESTING.md) before deployment.

## Trust boundaries

| Boundary | Required control | Negative test |
| --- | --- | --- |
| Page to extension | Validate sender, active tab, frame, generation and action. Resolve a registered image ID to a permitted source. Restrict scheme, destination, MIME, bytes and redirects. Omit credentials by default. | A forged message, changed URL or navigation must produce no unintended request. |
| Extension to site, CDN or service | Request each necessary origin from a user action. Track site activation separately from CDN, worker and provider access. Recheck revocation before fetch. | Denial leaves originals visible and disables background work for that origin. |
| Settings to provider | Keep keys in trusted contexts. Bind credentials to exact origins. Use HTTPS for remote providers and authenticated encrypted access to paired services. Reject URL credentials, untrusted redirects and secret-bearing imports. | Changing an endpoint never reuses an old key. Imported settings cannot approve a route. |
| Browser to worker | Bind to loopback by default. Require explicit pairing, authentication and encrypted transport for remote access. Allow exact web origins, validate client authorization independently of CORS and bound rates. | Reject unauthorized remote requests, disallowed origins and excessive jobs. |
| Files and model output | Bound bytes, pixels, file count, total expansion, response length and concurrent decodes. Decode permitted raster types only. Render strings as text. | Oversized, malformed, nested or active content fails without unbounded allocation or HTML execution. |

## Implementation details

- Use [temporary tab access](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) for a user activation and `scripting` for programmatic injection where required. [Cross-origin fetches](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests) belong in the privileged client with narrow host grants. [Request optional origins](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/permissions/request) from explicit user actions.
- Allow image access only for the active reader operation. Never offer a general URL fetcher, pass arbitrary headers from a page, spoof a referer or forward browser cookies to the OCR service. Keep provider and worker routes separate from image routes.
- Use memory-only keys by default. Explain the local-storage risk before offering remember-on-device. Keep secrets outside content scripts, sync, logs, telemetry, error payloads, exported settings and caches. Require a fresh decision when changing a provider.
- Keep browser CORS allowlists specific to the deployed origin. If a browser blocks a [mixed-content request](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Mixed_content), offer an HTTPS endpoint, paired extension or same-machine local reader. Do not lower browser protections. No general-purpose server proxy or web-page messaging bridge is planned. On local loopback sessions (`127.0.0.1` / `localhost`) of `@manglify/web`, a strictly-scoped, same-origin stateless fallback (`/api/ai-relay`) may relay only OpenAI-compatible `/chat/completions` (`POST`) and `/models` (`GET`) requests after direct browser CORS fails; it enforces DNS-resolved SSRF blocking of private/link-local IPs, rejects URL credentials and redirects, caps payload size at 2 MiB, and never logs or stores keys or bodies.
- Pin dependencies and model revisions. Validate model checksums, review licenses and provide an explicit preparation step for offline use. Disable runtime model downloads in offline sessions.
- Cap initial worker input at 16 MiB compressed and 32 megapixels decoded per request, with one running job and two queued per device. Treat these as starting guardrails. Measure and revise in Phase 0. Stream and count bytes even without Content-Length. Tile larger sources on the client. Disable body logging and temporary-file buffering at every managed ingress.

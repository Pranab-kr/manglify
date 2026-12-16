# Manglify Store Listings & Submission Drafts (`v0.1.0`)

> [!IMPORTANT]
> These drafts describe **unsigned release candidates** built from pinned lockfiles. No Chrome Web Store or Firefox Add-ons (AMO) submission or store acceptance has taken place. Screenshots and listing examples must use authorized synthetic test pages (such as `experiments/feasibility/fixtures/images/ja_page.png`, `ko_strip.png`, `zhs_page.png`, `zht_page.png`, and synthetic Playwright Studio renders) — never private or copyrighted manga artwork.

---

## 1. Chrome Web Store Listing Draft

- **Name**: `Manglify`
- **Short Summary (132 chars max)**: `Translate manga, manhwa, and manhua text regions using your own local or approved OCR and OpenAI-compatible AI endpoints.`
- **Category**: Productivity / Accessibility
- **Package Artifact**: `apps/extension/.output/manglifyextension-0.1.0-chrome.zip` (unsigned release candidate; verify exact SHA-256 in `.release-output/SHA256SUMS.txt`)

### Detailed Description
Manglify lets readers translate Japanese manga, Korean manhwa, and Chinese (Simplified and Traditional) manhua directly on web reader pages without accounts, tracking, or a centralized Manglify proxy.

**How it works**
- **Explicit activation only**: Manglify does NOT inject scripts into all pages automatically. Click the toolbar icon (`activeTab`) or opt into a specific site origin in Options.
- **Mode A (Default — OCR + Text Translation)**: Selected page or cropped region pixels are sent strictly to your configured OCR worker (default loopback `http://127.0.0.1:8000` or an explicitly paired HTTPS PC endpoint). Only ordered dialogue lines, matching local glossary terms, instructions, and bounded prior-page text context (`<= 3` prior pages) are sent to your chosen OpenAI-compatible text endpoint.
- **Original artwork preserved**: Failed translations, unboxed narration, and sound effects (default `"preserve"`) leave original artwork visible. Switch between English and Original with zero network calls.
- **Inline inspect & editing**: Correct OCR text (reusing cached OCR), edit English lines manually (manual edits override delayed replies), adjust region bounds, or retry a single region without re-translating neighboring lines.
- **Offline fonts bundled**: Comic Neue (`400` and `700`) is bundled inside the extension package (`OFL-1.1`), making zero external font CDN calls.

### Single-Purpose & Permission Justification (Chrome Web Store Privacy Tab)
- **`storage`**: Persists local settings, per-origin preferences, series glossaries, optional reading history (off by default), sanitized per-chapter metrics, and optional explicit remember-on-device keys.
- **`activeTab`**: Grants temporary access to the active tab only when the user explicitly clicks the Manglify extension icon or context menu.
- **`scripting`**: Programmatically injects the Shadow DOM overlay script only into user-activated tabs or explicitly opted-in origins (`content_scripts` is omitted from the manifest).
- **`contextMenus`**: Adds user-triggered "Translate Page" and "Select Region" actions without background page injection.
- **`optional_host_permissions` (`https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`)**: Requested at runtime on explicit user action only for approved reader sites, third-party image CDNs, local/paired OCR workers, and consented AI providers. Zero static `host_permissions` are requested at install time.
- **User Data / No Central Collection**: Manglify operates zero developer-hosted analytics, sync, or proxy servers. Page content and dialogue travel solely from the user's browser to endpoints configured and consented to by the user.

---

## 2. Firefox Add-ons (AMO) Listing Draft

- **Add-on ID**: `manglify@manglify.app`
- **Minimum Versions**: Firefox Desktop `140.0+` (`gecko.strict_min_version`), Firefox Android `142.0+` (`gecko_android.strict_min_version`)
- **Package Artifact**: `apps/extension/.output/manglifyextension-0.1.0-firefox.zip` (unsigned MV3 archive)
- **Reviewer Source Archive**: `.release-output/manglify-v0.1.0-source.tar.gz` (full workspace source including `@manglify/shared`, excluding `.env`, model weights, `node_modules`, and `.venv`)

### `data_collection_permissions` Justification
In `apps/extension/wxt.config.ts`:
```json
"data_collection_permissions": {
  "required": ["websiteContent"],
  "optional": []
}
```
- **Why `websiteContent` is declared**: When the reader activates Manglify and clicks translate, selected page/crop image pixels are transmitted to the user-configured OCR worker (`POST /api/v1/ocr`), and recognized dialogue strings are transmitted to the user-configured OpenAI-compatible AI endpoint (`/v1/chat/completions`).
- **Why `optional` is `[]`**: Manglify performs zero developer telemetry, zero crash reporting, zero analytics, and zero account tracking. All diagnostics (per-chapter timings and token counts) remain strictly local in extension storage with URLs and credentials stripped.
- **Verified against network traces**: Confirmed in Playwright E2E and Vitest privacy checks that pre-activation page loads, Compare Original toggles, `local-only` blocked cloud routes, and denied CDN origins make `0` outbound requests.

### Reviewer Build Reproduction Steps (from Clean Checkout)
```bash
# 1. Exact workspace toolchain: Node.js 26.x, pnpm 12.21.0
pnpm install --frozen-lockfile

# 2. Build shared workspace dependency + both MV3 targets + zips
pnpm build
pnpm --filter @manglify/extension zip:chrome
pnpm --filter @manglify/extension zip:firefox

# 3. Verify Firefox AMO lint and release manifest/checksum checks
pnpm --filter @manglify/extension lint:firefox
pnpm release:verify
```
Compare output SHA-256 digests against `.release-output/SHA256SUMS.txt`.

---

## 3. Authorized Screenshot Inventory (Synthetic Only)

Only authorized synthetic pages and fixtures are approved for public listing screenshots:
1. **Extension Overlay (Vertical JA + RTL Compare)**: Generated from `experiments/feasibility/fixtures/images/ja_page.png` and synthetic Playwright reader renders.
2. **Web Reader & Studio (KO Seam / Canvas Export)**: Generated from `experiments/feasibility/fixtures/images/ko_strip.png` and synthetic `800x1200` CBZ fixtures (`apps/web/tests/studio.spec.ts`).
3. **Settings & Privacy Controls**: Extension Options / Popup and Web `/settings` + `/privacy` captured in test profiles with mock loopback endpoints (`127.0.0.1`) and zero live credentials.

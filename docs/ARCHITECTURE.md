# Manglify architecture

The client owns page selection, reading order, credentials, model calls, caches and rendering. The Python worker processes pixels for one request. It has no translation credentials, outbound provider route or persistent page cache.

```mermaid
flowchart LR
    E["WXT extension background"] --> C["Shared client pipeline"]
    W["Web reader in browser"] --> C
    C -->|"Mode A · selected pixels"| O["OCR worker"]
    O -->|"regions, OCR, temporary patches"| C
    C -->|"ordered text, glossary, context"| T["Approved text endpoint"]
    T -->|"English by ID"| C
    C -->|"Mode B · explicit image consent"| V["Approved vision endpoint"]
    V -->|"text and candidate boxes"| C
    C <-->|"validated records only"| D["Local IndexedDB"]
    C --> R["Shared layout and render plan"]
    R --> E1["Extension overlay"]
    R --> W1["Reader, editor and export"]
```

## Ownership and planned paths

| Component | Responsibilities |
| --- | --- |
| `experiments/feasibility/` | Disposable local experiment with reviewed fixtures. It runs before any workspace packages exist. |
| `packages/shared/src/contracts/` | TypeScript and Zod schemas, versioned wire fixtures, coordinate transforms and error codes |
| `packages/shared/src/ai/` | Browser-safe fetch adapter, prompts, capability tests, ID validation, route policy, cancellation and usage |
| `packages/shared/src/pipeline/` | Page jobs, chapter state, reading order, edits and cache invalidation |
| `packages/shared/src/layout/` | Line breaking and a common render plan for HTML and Canvas |
| `packages/shared/src/cache/` | Hashing, explicit storage record constructors and IndexedDB implementation |
| `services/ai-worker/app/` | FastAPI, Pydantic, bounded image decoding, detection, bubble segmentation, OCR and optional inpainting |
| `apps/demo/` | Local browser harness for proving integration before either product UI |
| `apps/extension/` | WXT, React, TypeScript and Tailwind. Background owns network access and secrets. Content script measures pages and applies overlays. |
| `apps/web/` | Next.js App Router, React and Tailwind. Local file handling and translation run in browser components, with a stateless loopback-only `/api/ai-relay` CORS fallback restricted to OpenAI-compatible `/chat/completions` and `/models` endpoints when direct browser fetch is blocked by missing upstream CORS headers. |
| `scripts/benchmark/` | Repeatable quality, memory and timing reports for each model and device |

## Mode A — default OCR and text translation

1. The reader activates translation for a page, selection or chapter. Resolve allowed destinations and take a snapshot of the settings for this job.
2. Bind each source to a stable page ID and generation. Decode upright, crop the requested region and record the coordinate transform. Transmit only pixels needed for the selected scope.
3. Look up [OCR records](API_CONTRACTS.md). For a miss, send bounded binary input to `POST /api/v1/ocr`. The worker returns text regions, optional bubble interiors and temporary cleaning hints. Cross-image seams follow the [strip protocol](OCR_PIPELINE.md).
4. Apply corrections, order dialogue and select relevant glossary terms and earlier lines. Build the translation key from this exact input. The client calls the [approved provider](AI_PROVIDERS.md) on a miss.
5. Validate each returned ID. Compose only valid translations over the source. Discard stale responses after navigation, edits, cancellation or source replacement. Keep original pixels available for comparison.
6. Store allowlisted results locally when enabled. On a cache hit without a complex patch, use a readable caption or request fresh cleaning with permission. A text cache hit never implies a stored crop.

## Mode B — optional direct vision

The client skips the worker and discloses the image destination before sending a selected crop to a capable provider. Validate candidate regions, map them into source space and show editable previews. With unreliable geometry, show a transcript or let the reader mark a box. Leave the artwork intact. Disable automatic image forwarding to alternate providers.

## Operational boundaries

- A local endpoint is resolved on the device running the client. A phone needs an explicitly configured, authenticated path to its paired PC. A hosted web server cannot supply access to the reader's loopback interface.
- Use the same pipeline in both clients with separate storage namespaces. A page script never receives a provider key. Share sanitized settings through explicit file export and import.
- Run the worker on CPU first. Enable accelerated backends only after [measuring](TESTING.md) the actual workload. Keep one bounded inference queue per device and expose overload as a retryable error.
- [Security](SECURITY.md) applies at entry points, [privacy](PRIVACY.md) throughout processing and [interaction design](UI_UX.md) at every visible state.

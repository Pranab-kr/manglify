# Privacy requirements

This is a design specification. Publish a user-facing policy after checking the actual release builds and deployment configuration.

| Operation | Data leaving the client | Retention controlled by Manglify |
| --- | --- | --- |
| Local reading | No archive upload. Opening a website still contacts that website. | Files, object URLs and decoded pages remain in session memory. Release them on close. |
| OCR mode | Chosen pixels and processing options go to the selected worker. | Release worker buffers after success, cancellation or failure. Disable image storage, temporary uploads and request-body logs. |
| Text translation | Selected dialogue, matching glossary entries, instructions and bounded previous context go to the chosen endpoint. | Cache only [approved records](API_CONTRACTS.md) on the device when enabled. |
| Direct vision | Selected pixels and instructions go to the named vision endpoint after separate consent. | No persistent page, crop, mask or cleaned patch. External providers have their own handling policies. |
| Export | The user chooses a destination for a rendered image, archive or settings file. | Export is an intentional user action. Omit keys, custom headers, history and consent grants from settings. |

## Reader controls

- Before first use display the worker and provider origins, data categories, selected scope and any fallback destination. A local-only profile blocks unapproved networking even on error or retry. A separate route is required to use an explicitly paired PC.
- Offer a cache-off mode. Default translation and OCR records expire after 30 days or earlier under a combined 50 MiB least-recently-used cap per client. Enforce expiry on lookup and startup. OCR text and translated dialogue can reveal reading content.
- Keep history optional and separate. Store user-created glossaries and saved corrections until removed. Explain that reopening a local chapter requires reselecting the file. Allow clearing cache, history, edits, glossary, credentials and all local data independently.
- Omit image and text payloads, page URLs, prompts, tokens and credentials from diagnostics. Keep aggregate timings and token counts local. Distinguish system-controlled handling from provider policies. Never promise deletion from a third-party service.

## Extension disclosures

Review [Mozilla's built-in consent requirements](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/). Declare `browser_specific_settings.gecko.data_collection_permissions` with the categories actually transmitted, including `websiteContent` for transmitted page content. Review other categories against real network traces. Target Firefox desktop 140+ and Android 142+ for built-in consent, raising these floors if other features require it. Test grant, refusal, revocation and changed destinations. Browser permission and reader authorization are distinct.

Verify the installed builds, listing, settings screen and deployed worker agree before publishing. Include operator contact, deployment scope, deletion instructions and any external provider links in the release policy.

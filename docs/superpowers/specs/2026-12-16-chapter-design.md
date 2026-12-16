# Fast chapter translation

One click starts the visible panels first and keeps working through discovered chapter images. Report completed, pending and failed counts; allow cancellation. Prioritize newly visible panels, retain successful translations and pick up late images. Preserve artwork on failure.

## Approaches

Use bounded cross-panel text batches with overlapping scanning. The existing single-panel loop waits for network replies before scanning again. A single giant chapter request would delay the first result and make one failure expensive. Respect provider limits across batches and show why work paused.

Offer Chrome's on-device translator separately from configured providers. Check availability and provide a one-click sample and language download. Keep OCR local for this path and never silently send text to another translator. Google Cloud billing and keys are outside this path.

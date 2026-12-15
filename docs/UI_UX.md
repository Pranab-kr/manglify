# Reader and editor behavior

## First translation

1. The reader activates the extension or selects a local file. Show source language, reading direction, OCR destination, model destination and a connection test. Explain local, paired and cloud processing separately.
2. Default to **Translate this page**. Offer **Select region** and an explicit chapter action with estimated scope. An optional reading-ahead setting may queue two nearby pages within the authorized selection.
3. Show queued, recognizing, translating, rendering and completed counts with cancel and retry controls. A failed region keeps its original text and a short reason. Never hide source text before its replacement fits.
4. Hold to compare or use a persistent Original / English switch. Switching views must make zero network calls. In inspect mode, show source text, OCR confidence when available, provider used and correction controls.
5. Let readers drag a selection, adjust corners using a keyboard or touch, correct OCR, change reading order and retry one bubble. Preserve verified neighbors. Manual English edits take precedence over background replies.

## Extension

Offer a draggable, collapsible button after activation with a quick drawer for scope, language, direction, original view, sound effects and cancellation. Save position and opt-in behavior per origin. Keep controls clear of page-turn zones. Outside inspect mode the overlay passes pointer events through to the page. Test scroll, pinch, zoom, orientation, focus and screen reader labels.

## Web routes

| Route | Expected behavior |
| --- | --- |
| `/` | Local dropzone and file picker, supported formats, extension setup |
| `/reader` | Gapless vertical, single page and desktop right-to-left spread. Touch, keyboard and visible controls. |
| `/studio` | Adjust source and English, add or remove regions, change font, color, alignment and bounds, undo edits, compare and export |
| `/glossaries` | Series terms, aliases, notes and register preferences. Review proposed names before adding them. |
| `/settings` | Worker and provider tests, model selection, prompt and quality presets, offline and cache controls, sanitized transfer |
| `/privacy` | Verified release disclosures and deletion controls |

## Failures

Permission denied, blocked image, missing worker, unknown language, unavailable model, rate limit, refusal and invalid output each need a specific explanation. Offer only available actions, including keep original, edit, reconnect, choose a supported source or try an approved route. Show when an operation may incur a new charge.

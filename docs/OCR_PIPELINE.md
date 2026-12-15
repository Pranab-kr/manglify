# OCR and page geometry

## Detection, segmentation and recognition

1. Decode upright, validate dimensions and record each crop, scale and tile offset. The client retains the source dimensions so that a compressed input can still map back to the original.
2. Detect text blocks, line orientation and text masks. Evaluate [comic-text-detector](https://github.com/dmMaze/comic-text-detector) as a candidate. Its documented outputs describe text. Speech balloon interiors need their own step.
3. Estimate enclosed interiors from contours or a separate segmentation model. Associate text lines by mask overlap and containment. Group related lines only inside the same verified interior. Exclude the border and tail when deriving `innerBox`. Distinguish panels from bubbles.
4. Preserve narration, floating text and sound effects as separate regions. Where the interior is uncertain, keep the text bounds and use an adjacent caption or manual selection. Never fill an unverified rectangle over art.
5. Use a script classifier or multilingual probe for Auto. Kana and Hangul are useful hints. Han-only lines can be ambiguous. Use chapter evidence, return `unknown` when needed and offer a source override. Evaluate manga-ocr for Japanese and PaddleOCR candidates for Korean and both Chinese scripts independently. Preserve meaningful punctuation. Do not manufacture confidence scores.
6. For a verified uniform interior, infer a fill and contrasting ink from nearby pixels. For textured regions default to a caption. Evaluate cropped LaMa inpainting later, constrained to the text mask. Padded patch bounds are independent of the typesetting box.

## Two kinds of seams

**Inside one request** — Begin experiments at a 1,400 px window with 250 px overlap for tall inputs. Compare overlap, line direction and boundary continuity in full-image pixels. Merge duplicate detections before recognition. Expand the crop when necessary. Do not join adjacent speech bubbles merely because they overlap vertically.

**Between source files** — In vertical mode, check page order, compatible widths, gaps and edge-touching candidates. For two authorized neighboring images, create one bounded strip from the bottom and top edge bands at a common scale. Submit it as a normal OCR image. Keep an in-memory segment map of source IDs, rectangles, scales and offsets. Map the single recognized group back to clipped fragments on both pages. Suppress duplicate partial detections. Lay out one translation on a continuous strip surface and clip it per page for export.

For a source composed as `stripY = offset + (sourceY - cropTop) * scale`, invert with `sourceY = cropTop + (stripY - offset) / scale`, then normalize to that file's height. Apply the corresponding horizontal transform. Test unequal widths, unequal heights and fractional scales. A lone edge fragment in single-page mode stays editable. Do not load an unselected neighbor.

## Reading and rendering

- Sort panels before lines. Use right-to-left panel bands for manga, left-to-right for selected layouts and increasing vertical position for strips. Use a stable tie-breaker and expose order corrections when panel detection is uncertain.
- Measure the actual bundled font, wrap at word boundaries, hyphenate long tokens and binary-search the largest fitting font within the user limits. When even the minimum fails, use a readable expandable caption.
- Position against the displayed image content rectangle, including letterboxing, clipping, transforms and scale. Recompute on layout, orientation, font and source changes. One layout plan supplies both overlay lines and export coordinates.
- Compare before and after with [annotated fixtures](TESTING.md). Record misgrouping, border damage, lost text and missed regions separately.

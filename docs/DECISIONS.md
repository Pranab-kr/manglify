# Engineering decisions

These decisions shape the [roadmap](../PLAN.md). Revisit them when measured results change. Record the evidence, affected phases and migration impact with each change.

| Decision | Rationale | Revisit when |
| --- | --- | --- |
| Measure before building both clients | Incorrect placement would affect every reader. A small local experiment exposes model and hardware limits early. | Phase 0 establishes a baseline and identifies unsupported cases. |
| Client orchestrates translation | Local endpoints resolve on the reader's device. Only the approved endpoint needs a provider key. | A deployment needs delegated credentials and can isolate users and destinations. |
| Separate OCR from balloon segmentation | A text mask describes the glyphs. Text fitting needs a safe interior and a way to preserve artwork when uncertain. | A tested model can produce both with acceptable accuracy. |
| Share schemas and layout in TypeScript | The extension, reader and exporter need matching coordinates and line breaks. Python consumes the same versioned fixtures. | Cross-client tests reveal a rendering difference. |
| Keep image assets transient | Caching an entire OCR response could retain inpainted crops. Local text records are sufficient for most repeat visits. | Any proposed image retention receives a separate privacy review. |
| Test Firefox Android in Phase 4 | Mobile activation, lifecycle and permission behavior need installed-device tests. | Required APIs or store consent rules change. |
| Qualify each Chromium browser separately | Installing one MV3 package does not prove mobile compatibility. [Kiwi's upstream project](https://github.com/kiwibrowser/src.next) is archived and excluded from release targets. | A maintained browser passes the device suite. |
| Explicit settings transfer | Sharing a complete profile could expose credentials or silently change a destination. | A scoped, authenticated transfer protocol is justified. |

## Pending evidence

- Record OCR model revisions, licenses, supported scripts, input limits and CPU/GPU profile in Phase 0.
- Choose optional inpainting and direct vision defaults from measured placement quality and memory costs. Both start disabled.
- Track CBR, secondary mobile browsers and optional hosted GPU packaging separately from the required launch paths.

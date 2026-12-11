# 0085 — Corrupt image data: refuse at ingest, withdraw on provider refusal

Date: 2026-12-11 · Status: accepted

## Context

A truncated or corrupt image read with `read` or attached with `@image` became
a typed image part after only a size check. Its bytes are persisted on the
event (`user_message.attachments`, `tool_result.image`) and replayed into every
later request. A provider that rejects image data (e.g. `[truncated_image] An
image's data is incomplete (truncated), in this message or an earlier one`)
therefore rejects every later call too: the session cannot continue, and
resume/fork inherit the poison (#1789). ADR-0084 forbids silent media removal.

## Decision

- **Refuse at ingest.** Before an image becomes a part, `inspectImage` reads the
  format from the magic number and checks structural completeness (PNG chunk
  walk to IEND, JPEG segments to a scan followed by EOI, GIF trailer, WebP RIFF
  size). A refused `read` is a tool error the model can work around; a refused
  mention is a `mention_warnings` entry. The media type comes from the bytes,
  not the extension. Pixel data is not decoded.
- **Withdraw on refusal.** When a model call fails with an `invalid_request`
  that names images while the context holds images, the loop appends a visible
  `images_dropped` event, replaces every image in the provider context with
  `IMAGE_WITHDRAWN` text (tool-result pixels are dropped and the note appended
  to the output), and retries the call. It stops when no image is left, so the
  retry never loops; a later image (a fixed copy re-read) is new context.
- The provider does not say which image it refused, so all of them go. The
  model keeps its earlier text descriptions.
- The log keeps the bytes (principle 2). Replay applies the same withdrawal at
  the event's position, so resume and fork match the live context.

## Consequences

- This is a visible removal, so it is allowed under ADR-0084's "no silent media
  removal" rule. The TUI renders it as an info block with the provider's
  refusal.
- The match is broad (`invalid_request` + "image"): a false positive costs the
  images in context plus one retry, and the alternative is a dead session.
- Sessions poisoned before this change recover on their next call: the
  refusal withdraws the replayed images.
- Browser screenshots and extension-tool images are not inspected at ingest;
  the withdrawal path covers them.

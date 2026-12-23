---
status: accepted
date: 2026-12-23
---

# Defer prompt references to outgoing screening and allow non-text media

## Context and problem statement

In OpenCode 2.6.7, `session.prompt` runs before OpenCode materializes
attachments and skills. A user who types `@file`, `@dir`, `@agent` or `/skill`,
or attaches a screenshot, PDF or stored `media:` reference, sends a `file:` URI,
skill ID, agent entry, prompt metadata or non-text `data:` URI at admission.
OpenCode then reads `file:` targets directly through `FSUtil` without invoking
tool hooks, resolves `/skill` instructions, stages blobs in `SessionBlob` and
stores the materialized prompt in local session history before assembling the
outgoing model request.

Under [MADR 0011](0011-screening.md), prompt admission rejected all `file:`
URIs, URI sources, mentions, agents, skills, prompt metadata and non-text media
because outgoing model request screening did not exist yet. Should GateGoblin
continue rejecting these prompt features, inline and screen `file:` targets at
admission, or defer resolved reference contents to outgoing model screening and
allow non-text media?

## Decision drivers

Keep interactive OpenCode workflows (`@file`, `@dir`, `@agent`, `/skill`,
screenshots and PDFs) usable while preventing unscreened text from reaching a
model provider. Avoid duplicating OpenCode's file, directory, skill and media
loaders inside the admission hook. Leave secret detection to
[Betterleaks](0021-detection.md).

## Considered options

- Keep blocking all deferred references, skills, metadata and non-text media at
  `session.prompt`. This preserves strict pre-storage screening under
  [MADR 0011](0011-screening.md) but makes `@file`, `/skill` and screenshots
  unusable.
- Read and inline `file:` text targets inside `session.prompt` while keeping
  `/skill` and non-text media blocked (or allowing only `/skill`). This keeps
  `@file` secrets out of local storage but duplicates OpenCode's file and
  directory resolution and still blocks screenshots and PDFs.
- Screen admission-visible fields (`prompt.text`, inline text `data:` URLs,
  names, descriptions, mentions, URIs, agent names, skill IDs and plain-JSON
  metadata) at `session.prompt`, defer materialized `file:` and `/skill` text
  to outgoing model request screening, and allow non-text media unscreened.

## Decision outcome

Adopt the third option as a deliberate refinement to prompt admission under
[MADR 0011](0011-screening.md) and [MADR 0005](0005-failures.md).

At `session.prompt`:

- Screen `prompt.text`, attachment names, descriptions and mention text, and
  redact findings in place.
- Decode every `data:` URL up to OpenCode's 20 MiB attachment limit and
  classify its bytes using OpenCode 2.6.7's sniffing rules (`Mime.detect`).
  Screen any `data:` URL that OpenCode classifies as `text/plain` at admission
  before storage, regardless of its declared MIME label, and reject declared
  `text/plain` payloads that contain invalid UTF-8, NUL bytes, unsupported
  terminal controls or media signatures.
- Allow genuine non-text media (`image/*`, `application/pdf`, `audio/*`,
  `video/*`, binary `data:` URLs, `file:` references to media and `media:`
  references) through `session.prompt` unscreened.
- Screen `file:` and `media:` URIs, `source.uri`, `agent.name`, `skill.id` and
  plain-JSON `metadata` as non-editable fields in the same admission batch.
  Block the submission if any of those identifiers, URIs or metadata fields
  contain a finding, or if `metadata` is not plain JSON within budget. Reject
  other URI schemes.

After admission, rely on outgoing model request screening (`http.request` and
`experimental.ws.send`) to screen and redact materialized `@file` text, `@dir`
listings, `/skill` instructions and re-attached text `media:` blobs before
transmission to the model provider.

## Consequences

- Interactive `@file` (including line ranges), `@dir`, `@agent`, `/skill`,
  benign `metadata` and image/PDF/media attachments work on OpenCode 2.6.7.
- Materialized contents of `file:` targets, `/skill` instructions and staged
  attachments enter OpenCode's local session history and `SessionBlob` before
  outgoing request screening, matching the local-history trade-off already
  accepted for streamed assistant replies in [MADR 0011](0011-screening.md).
- GateGoblin cannot inspect pixels, PDFs or binary media for secrets because
  [Betterleaks](0021-detection.md) operates on text. A secret inside a
  screenshot, PDF or binary attachment can reach local storage and the model
  provider unchecked.
- Outgoing model requests remain subject to the 8 MiB request scan budget
  ([MADR 0020](0020-request-preparation.md)). Because outgoing screening counts
  both the wire JSON body and decoded strings against that budget, cumulative
  non-resized base64 media in active session history above roughly 3 MiB raw
  causes outgoing requests (including later text-only turns in the same session
  that replay that history) to be withheld until the session is compacted or
  replaced.

## Confirmation

In the [installed OpenCode 2.6.7 tests](../../tests/host/installed.test.ts) for
[#69](https://github.com/nb-99/gategoblin/issues/69):

- Submit `@file` (full file and `?start=&end=` range), `@dir` and `/skill`
  prompts whose targets contain both benign controls and synthetic markers.
  Verify that admission succeeds, local history receives the materialized
  prompt, and outgoing HTTP and WebSocket model requests deliver the benign
  controls with every synthetic marker redacted.
- Submit clean `@agent`, benign `metadata`, inline PNG (`data:image/png`),
  `file:` PNG and stored `media:` attachments. Verify that the vision-capable
  loopback provider receives the benign prompt and image intact.
- Submit UTF-8 text containing a synthetic marker disguised as
  `data:image/png;base64,...`, plus UTF-8 text ending in a truncated multi-byte
  sequence disguised as `data:application/octet-stream;base64,...`, and verify
  that GateGoblin screens and redacts both at admission before storage while
  admitting clean truncated UTF-8 text.
- Submit synthetic markers in `file.uri`, `file.source.uri`, `agent.name`,
  `skill.id` and `metadata`, plus non-plain `metadata` and unsupported URI
  schemes, and verify that `session.prompt` blocks each submission before the
  inbox or provider.

## More information

- [Issue #69](https://github.com/nb-99/gategoblin/issues/69)
- [MADR 0005](0005-failures.md)
- [MADR 0011](0011-screening.md)
- [MADR 0021](0021-detection.md)
- OpenCode 2.6.7 [`session/prompt.ts`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/prompt.ts)
  and [`mime.ts`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/mime.ts)

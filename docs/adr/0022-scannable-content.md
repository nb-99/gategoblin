---
status: accepted
date: 2026-12-23
---

# Screen scannable text without disabling host features

Refines [MADR 0005](0005-failures.md), [MADR 0011](0011-screening.md) and
[MADR 0020](0020-request-preparation.md).

## Context and problem statement

OpenCode provides features that carry non-scannable content or resolve content
after an early hook: `@file`, `@dir`, `@agent`, `/skill`, prompt metadata,
images, PDFs, audio, video, `media:` references, Code Mode tool execution and
non-text tool results.

Earlier hooks treated anything GateGoblin could not fully scan at that point as
a screening failure and blocked it. That posture made normal OpenCode workflows
unusable and led to fragile host-internal parser duplication (such as mirroring
OpenCode's MIME sniffer at prompt admission).

How should GateGoblin behave when a host feature carries content that cannot be
scanned at a given hook, or cannot be scanned as text at all?

## Decision drivers

Let users use OpenCode normally without disabling host features. Screen every
scannable text surface at our hooks while keeping the plugin small, maintainable
and independent of OpenCode's internal loaders and sniffers. Leave secret
detection to [Betterleaks](0021-detection.md).

## Considered options

- Block any host feature, content type or reference that cannot be fully
  verified at every hook. This prevents unscreened data from entering local
  history but breaks normal OpenCode features and grows host-coupled parsers.
- Screen all scannable text that reaches each hook, fail closed when scanning
  that text fails or flags a non-editable value, and pass non-scannable content
  and deferred references through untouched so later hooks screen any text they
  produce.

## Decision outcome

Adopt the second option as GateGoblin's general boundary across all hooks:

- **Never disallow normal OpenCode features or non-scannable content.** Screen
  the scannable text available at each hook; pass non-text media, binary data,
  deferred references and host features without text payloads through unchanged.
- **Fail closed on scannable text, not on non-scannable content.** Apply
  [MADR 0005](0005-failures.md) (withhold on scanner outage, timeout, malformed
  output or non-editable finding) to scannable text. Do not treat non-text
  media, deferred references or host execution modes as screening failures.
- **Do not duplicate OpenCode's internal loaders or MIME sniffers.** Rely on
  outgoing model request screening (`http.request` and `experimental.ws.send`)
  to screen whatever text OpenCode materializes before transmission to a model
  provider.

Applying this boundary across the verified OpenCode 2.6.7 hooks:

- **Prompt admission (`session.prompt`):** Screen `prompt.text`, attachment
  names, descriptions, mentions, URI strings, `source.uri`, agent names, skill
  IDs, plain-JSON `metadata` and inline UTF-8 `data:` payloads declared as
  `text/*`, omitted MIME, structured text (`application/json`, `*+json`,
  `application/xml`, `*+xml`, `application/yaml`, `application/x-yaml`,
  `application/toml`, `application/javascript`) or UTF-8
  `application/octet-stream` within the 8 MiB text budget. Redact display text
  in place; refuse flagged identifiers, URIs or metadata. Pass non-text `data:`
  media, binary or oversized `application/octet-stream` payloads and
  non-`data:` URIs (`file:`, `media:`, etc.) through without decoding or
  sniffing.
- **Tool execution (`execute.before` and `execute.after`):** Screen both direct
  and Code Mode tool calls identically. In tool results, screen all `text`
  blocks and inline scannable-text `data:` file blocks (including valid UTF-8
  `application/octet-stream` within budget), pass non-text `file` blocks
  (images, PDFs, binary media) and empty content arrays through untouched,
  withhold unknown non-protocol content block types, and drop oversized or
  non-plain `metadata`/`output` instead of withholding already-screened text.
- **Outgoing model requests (`http.request` and `experimental.ws.send`):** Skip
  standard base64 binary media payloads (`image/*`, `audio/*`, `video/*`,
  `application/pdf`) in protocol media fields when building scanner inputs and
  wire context so large attachments pass through untouched and do not exhaust
  the 8 MiB text scan budget across turns. Raise raw request and queue
  buffering from the 8 MiB per-request limit and
  [MADR 0020](0020-request-preparation.md)'s 32 MiB queue bound to 32 MiB per
  request and 128 MiB across up to 32 queued requests (preserving the 4:1 ratio
  while keeping the 8 MiB scanner text budget unchanged). Screen all remaining
  text in the request, including materialized `@file`, `@dir`, `/skill` and
  text `media:` content.

## Consequences

- Normal OpenCode workflows (`@file`, `@dir`, `@agent`, `/skill`, screenshots,
  PDFs, `read` on images/PDFs, Code Mode, dense `grep` results and multi-turn
  sessions with large media) work without GateGoblin-imposed feature bans.
- Materialized contents of deferred references (`file:`, `/skill`, `media:`)
  and staged attachments enter OpenCode's local session history before outgoing
  request screening, matching the local-history trade-off already accepted for
  streamed assistant replies in [MADR 0011](0011-screening.md).
- Secrets inside pixels, PDFs, audio, video or binary payloads cannot be
  detected by [Betterleaks](0021-detection.md) and pass through unchecked.
- Secrets inside text labeled with an uncommon text MIME type outside the
  structured-text allow-list (such as `application/x-sh` or `application/sql`)
  or deliberately mislabeled as a non-text `data:` MIME type skip early
  admission before local storage, while outgoing request screening still
  redacts them if OpenCode sends that text to a model provider.

## Confirmation

In the [installed OpenCode 2.6.7 tests](../../tests/host/installed.test.ts),
[tool tests](../../tests/host/tools.test.ts) and
[runtime tests](../../tests/scanner-runtime.test.ts) for
[#69](https://github.com/nb-99/gategoblin/issues/69):

- Verify `@file` (including `?start=&end=`), `@dir`, `@agent`, `/skill`,
  benign `metadata`, inline/file/`media:` PNGs and a 4 MiB PDF pass through
  across HTTP and WebSocket turns (including text-only follow-ups) while
  synthetic markers in materialized text and prompts are redacted before the
  provider.
- Verify Code Mode tool calls (`codemode: true`) are screened like direct tool
  calls in runtime tests: clean calls run, flagged arguments are refused.
- Verify tool results containing PNG `file` blocks pass through intact in
  installed tool tests, inline scannable-text `file` blocks are redacted,
  unknown non-protocol blocks are withheld, empty results pass through, and
  oversized or non-plain `metadata`/`output` is dropped without withholding
  screened text.
- Verify flagged identifiers, URIs and metadata at prompt admission are still
  refused before storage or provider delivery.

## More information

- [Issue #69](https://github.com/nb-99/gategoblin/issues/69)
- [MADR 0005](0005-failures.md)
- [MADR 0011](0011-screening.md)
- [MADR 0021](0021-detection.md)

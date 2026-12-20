---
status: proposed
date: 2026-12-19
---

# Use the supplied JSON as structured request context

## Context and problem statement

In [#52](https://github.com/nb-99/gategoblin/issues/52), a 2.52 MiB tool
result exceeded the 8 MiB scanner limit. The formatted context repeated the
wire, the escaped result and its decoded document. Which copies do we need?

## Decision drivers

Cover the request within the existing limits. Keep [detection in
Betterleaks](0021-detection.md) and preserve its findings across edits.

## Considered options

- Formatting every document exceeded the byte budget for distinct rows.
- Selecting subtrees by keyword made the plugin depend on detector rules.
- Using the supplied JSON preserves its layout and avoids extra copies.
  Detection can depend on that layout.

## Decision outcome

Propose using the wire and embedded JSON strings as structured context.
Require the wire to round-trip exactly. Reject lost members in embedded
documents. Use the original layout regardless of keys, spacing or content.

Keep distinct decoded strings and keys, numeric repeats and provider text
joins in the [same batch](0018-model-batches.md). Decode JSON escapes only
in complete JSON values. Screen logs and parser excerpts as supplied. Verify
the reconstructed request again. Tool inputs still require a defensive copy
because they can contain dynamic JavaScript objects.

## Consequences

The helper receives less text. Betterleaks may miss an assignment it would
recognize after reformatting. Distinct keys and values can exhaust the
4,096-field limit before the byte limit.

## Confirmation

In the [runtime tests](../../tests/scanner-runtime.test.ts), check both
hooks against the expected scanner inputs, including escaped keys, nested
values and split replies. Verify that findings cover literal copies outside
embedded documents and that ambiguous edits never reach the provider.

Require byte-exact clean delivery and verified redaction with distinct rows
above 2.52 MiB and five concurrent 2 MiB requests. Include a trailing newline,
indented JSON, multiline rows, an `authors` array and API logs.

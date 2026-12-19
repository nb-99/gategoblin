---
status: proposed
date: 2026-12-19
---

# Use canonical JSON as structured request context

## Context and problem statement

In [#52](https://github.com/nb-99/gategoblin/issues/52), a 2.52 MiB tool
result exceeded the 8 MiB scanner limit. The formatted context repeated the
wire, the escaped result and its decoded document. Which copies do we need?

## Decision drivers

Keep contextual assignments, literal repeats, exact wire checks and provider
text joins. Admit ordinary results within the existing limits.

## Considered options

- Formatting every view preserves the previous scanner input but limits
  long sessions.
- Formatting only decoded documents still exceeded the budget with distinct
  rows in the 2.52 MiB probe.
- Use each document's own serialization when it represents the decoded
  structure exactly. Formatting can affect detection, so compare outcomes.

## Decision outcome

Propose using the wire and embedded JSON strings as structured context.
Require the wire to round-trip exactly. Reject lost members in embedded
documents. If the only difference is JSON whitespace, use the embedded
text itself. Otherwise include a formatted decoded view. An escaped key
can establish that an otherwise ordinary value is a credential. Also format
members whose leading whitespace includes a line break. The scanner needs
the real line break between the assignment and its value.

Keep distinct decoded strings and keys, numeric repeats, decoded fragments
and provider text joins in the [same batch](0018-model-batches.md). Verify
the reconstructed request again. Tool inputs still require a defensive copy
because they can contain dynamic JavaScript objects.

## Consequences

The helper receives less text. A whitespace-sensitive rule may behave
differently on compact JSON. Single fields and the joined scan still have
to agree on every standalone finding. Distinct keys and values can exhaust
the 4,096-field limit before the byte limit.

## Confirmation

Compare both hooks with `2cb8a95` on the same inputs. Reject a lost finding,
changed fixture decision or ambiguous edit that reaches the provider. Check
escaped keys, leading line breaks and copies outside embedded documents in
the [runtime tests](../../tests/scanner-runtime.test.ts).
Require byte-exact clean delivery and verified redaction with distinct rows
above 2.52 MiB and five concurrent 2 MiB requests. Include a trailing newline,
indented JSON and multiline rows.

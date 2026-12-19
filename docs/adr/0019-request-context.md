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
- Reusing JSON with equivalent whitespace lost findings. Two line breaks
  before a colon hid an assignment. A note on the same line could suppress it.
- A separate formatting pass adds a helper exchange and separates the
  assignment from copies elsewhere in the request.
- Select extra context using the pinned scanner's keywords. This keeps one
  batch but ties the layout choice to the rule set.

## Decision outcome

Propose using the wire and embedded JSON strings as structured context.
Require the wire to round-trip exactly. Reject lost members in embedded
documents. Include a formatted document if decoding changes a key or value,
or if a colon has whitespace before it or more than a single ordinary space
after it. Some rules limit assignment spacing even without a line filter.

For other documents, format subtrees whose keys contain keywords from
Betterleaks filters that inspect surrounding lines. Include a preceding
label with its `value` member or the next array element. Check for keywords
near the end of a label, allowing the pinned rules' 20-character suffix.
Scan the whole string. Group adjacent assignments without copying shared
values twice. Only the first array element sits next to a parent label. Walk all
elements for their own assignments. Keep members whose values start with a
line break in the formatted view too. Restore real line breaks in that view.
Betterleaks decides what to redact.

Keep distinct decoded strings and keys, numeric repeats, decoded fragments
and provider text joins in the [same batch](0018-model-batches.md). Verify
the reconstructed request again. Tool inputs still require a defensive copy
because they can contain dynamic JavaScript objects.

## Consequences

The helper receives less text. A keyword in an ordinary key can still add
a large subtree. Selective formatting cannot guarantee equivalent results
for every layout. Single fields and the joined scan still have
to agree on every standalone finding. Distinct keys and values can exhaust
the 4,096-field limit before the byte limit.

## Confirmation

Compare both hooks with `2cb8a95` on the same inputs. Reject a lost finding,
changed fixture decision or ambiguous edit that reaches the provider. Check
escaped keys, structural whitespace, parent and sibling labels, unrelated
members and copies outside embedded documents in the
[runtime tests](../../tests/scanner-runtime.test.ts). Compare the keyword
list with the pinned [scanner configuration](../../tests/scanners/requests.test.ts).
Recheck the filters and assignment forms on scanner upgrades.
Require byte-exact clean delivery and verified redaction with distinct rows
above 2.52 MiB and five concurrent 2 MiB requests. Include a trailing newline,
indented JSON, multiline rows, an `authors` array and API logs.

---
status: accepted
date: 2026-12-20
---

# Leave secret detection to Betterleaks

## Context and problem statement

Betterleaks can flag an assignment in a reformatted JSON document but
return no finding for the original document and its decoded fields. Does
GateGoblin need to produce the alternate layout?

## Decision drivers

Cover the content available at [supported OpenCode hooks](0011-screening.md).
Keep ordinary calls usable and keep detection rules in one place.

## Considered options

- Generate alternate layouts to recover previous matches. This duplicates
  content and makes request preparation depend on scanner rules.
- Screen the supplied content and supported decoded representations.
  Equivalent documents can produce different findings.

## Decision outcome

GateGoblin sends all relevant content at each supported boundary to
Betterleaks. It decodes supported representations and joins fragments
that the protocol treats as one text. Betterleaks decides what is a secret.
GateGoblin does not interpret scanner rules, infer credential labels or
manufacture alternate layouts to trigger a match.

In model requests, decode complete JSON documents and string literals.
Screen other text as supplied. Interpreting backslashes in paths, logs or
incomplete parser excerpts as JSON escapes can exhaust the scan budget.

When OpenCode supplies an object instead of text, as it does for
[tool arguments](0017-tool-input.md), scan one fixed representation with
line breaks restored, along with the decoded keys and strings.

Accept a complete, validated scan with no findings as clean. Apply the
[returned ranges](0016-finding-ranges.md) and [fixture policy](0012-disclosure.md).
If screening fails or a finding cannot be handled safely, follow the
[failure policy](0005-failures.md).

## Consequences

An unrecognized credential can pass through. A match on a different
serialization alone does not establish a GateGoblin bug. Missing supported
content, incorrect decoding and ignored findings remain GateGoblin bugs.

## Confirmation

Check the scanner inputs and the destination separately. In the
[runtime tests](../../tests/scanner-runtime.test.ts), verify that both
model hooks submit the original request, decoded data and provider joins.
Check that a clean multiline tool argument passes in one scan attempt and
that a finding in the same argument blocks the call.
Require exact clean delivery, safe handling of findings and no delivery
after a failed check.

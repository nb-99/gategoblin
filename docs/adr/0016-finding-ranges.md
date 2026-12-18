---
status: accepted
date: 2026-12-18
---

# Return the final Betterleaks redaction ranges

## Context and problem statement

A [verified fixture](0012-disclosure.md) can touch an unrelated finding.
The rendered text alone does not say where one original value ended and
the next began. How can GateGoblin preserve just the fixture?

## Decision drivers

Keep Betterleaks responsible for detection, overlapping findings and literal
repeats. Apply trust only after a complete scan. Avoid copying large clean
inputs back through the pipe.

## Considered options

- Full rendered replies use the public API but lose the original boundaries.
- Public scanner spans require us to reproduce the redactor's repeat handling.
- A [build-time bridge](../../helper/spans.go) can expose the redactor's final
  ranges. This depends on a private function in the pinned source.

## Decision outcome

Use the bridge for [#14](https://github.com/nb-99/gategoblin/issues/14).
Check the protocol, Betterleaks version and [engine mode](0014-lazy-re2.md)
at startup. Validate each reply's request ID, input length, range count,
ordering and UTF-8 boundaries. Reuse the input only for a validated empty
range list or when every complete range matches a verified fixture.

## Consequences

The helper sends offsets instead of another copy of the content. Upgrades
must check that the private function still produces the same redactions as
the public API. Replace the bridge if upstream exposes equivalent ranges.

## Confirmation

Run the [Go comparison](../../helper/main_test.go) through `nix develop` and
the [runtime tests](../../tests/scanner-runtime.test.ts). Require byte-exact
agreement without trust and preserve only verified findings with trust.
Reject incompatible helpers and incomplete or malformed replies.

Run `nix develop .#evaluation -c just bench-runtime` on macOS and Linux.
In two initial Apple M4 Pro runs with 50 measured scans per row, clean 1 MiB replies
reduced peak Bun RSS from 49–51 MiB to 37–40 MiB. Their p95 fell from
1.96–2.01 ms to 1.79–1.84 ms. Marked replies showed no consistent latency
improvement until the client reused the request buffer. In the follow-up
run, marked 1 MiB p95 was 1.60 ms with ranges versus 1.88 ms with full
replies. Linux measurements are pending.

---
status: accepted
date: 2026-12-17
---

# Reuse one Betterleaks helper per active plugin instance

## Context and problem statement

Starting a scanner for every request exceeded the original 50 ms routine
budget on Linux. Reusing a scanner saves that cost, but several sessions
can be waiting when it crashes. How should GateGoblin screen their requests
without making the model repeat a tool call? This is the runtime choice for
[#13](https://github.com/nb-99/gategoblin/issues/13), separate from the
[repository scanner](0007-scanner.md).

## Decision drivers

Require offline operation, exact multiline redaction, preservation of benign
text and [no unchecked deliveries](0005-failures.md). Keep routine scans fast
and support [npm and Nix installations](0004-toolchain.md) on macOS and Linux.

## Considered options

- Gitleaks 8.30.1 detected all ten markers in [#7][detection]. The
  [comparison][comparison] found no replacement text and three shifted spans.
- A Betterleaks CLI per scan isolates failures. Both the [prerelease][costs]
  in [#10][startup] and the stable CLI in [#32][stable] missed the Linux budget.
- A persistent Go helper reuses the upstream redactor. Both engines matched
  all 12 expected outcomes in [#31][helper]. Go's standard library had lower
  routine p95 latency and peak memory than RE2 on both measured hosts.
- A server-wide helper could save memory, but couples the lifetime and
  recovery of otherwise independent plugin instances.

## Decision outcome

Pin Betterleaks 2.0.3 and reuse its Go redactor with the standard library's
regular expression engine.

Start one helper during [plugin setup](0002-plugin.md). Sessions at the same
active OpenCode location share it. Stop it and reject pending requests on
unload. Use private, length-prefixed stdin and stdout pipes. Validate each
reply against the current helper and request. Disable external validation
and analysis. Ignore workspace rules. Apply [fixture trust](0012-disclosure.md)
in GateGoblin only after a successful scan.

Before serving requests, verify that the helper redacts a synthetic marker
and preserves benign text exactly. If startup fails, keep protection active
and block affected deliveries. Repeat the checks after every restart.

The plugin owns an in-memory queue bounded by request count and bytes.
Process one scan at a time in arrival order. Reject excess requests without
displacing waiting callers. Never persist the queue.

1. If the helper exits, times out or returns an invalid reply, discard its
   output and replace it. Keep waiting requests in order. Use bounded backoff
   if the replacement cannot become ready.
2. After the replacement passes readiness checks, retry the interrupted scan
   once on the same input if the caller is still waiting. Keep the original
   deadlines. Never retry a cancelled or timed-out request.
3. If the retry fails, withhold that request. Resume the queue with a healthy
   helper. A finding is a successful scan and does not trigger a retry.

Only the scan can retry. Once the plugin reports failure to a caller, that
request is final. Recovery never releases unchecked content or repeats a tool
or model call.

## Consequences

Each active location consumes memory. A large scan or restart can delay other
sessions. Measure queue wait separately and add parallelism only if observed
delays justify it. The queue survives helper replacement, not plugin unload.

Ship a matching helper for each supported platform through both installation
paths. Roll back the plugin and helper together to a verified pair. Until one
exists, retain the deployment's existing protection. Never fall back to an
unverified scanner or bypass screening.

## Confirmation

The [matched comparison][results] measured these peak resident set sizes
(RSS) and worst p95 times in milliseconds, including pipe transfers. Reuse
cut routine latency by 101–198 times on macOS and 130–258 times on Linux
for matching 1 and 64 KiB inputs.

| Host         | Routine CLI | First reply | Warm routine | Warm 1 MiB | Warm peak RSS |
| ------------ | ----------: | ----------: | -----------: | ---------: | ------------: |
| macOS ARM64  |       40.77 |       37.12 |        0.393 |       2.44 |     44.25 MiB |
| Linux x86-64 |       91.74 |       80.44 |        0.702 |       6.02 |     35.27 MiB |

The first reply covered one marked 1 KiB input. Measure full readiness
separately. Require p95 at most 500 ms to readiness, 5 ms for warm routine
scans and 25 ms for warm 1 MiB scans. Require at least 20 routine scans/s
and 4 MiB/s at 1 MiB. Limit peak resident memory to 128 MiB per helper.
These are evaluation targets, not operational timeouts.

Require the following evidence before claiming support:

- Remove every mandatory marker, preserve benign controls exactly and verify
  zero outbound scanner requests. Neither host observed proxy connections.
  Linux tracing also found zero network calls. Direct macOS traffic remains
  unverified. Test trusted fixtures beside unrelated findings.
- In [#14][adapter], interrupt a scan with other callers waiting. Test one
  crash, repeated crashes, malformed replies, failed readiness, cancellation,
  timeout and overload. Require one outcome per caller, at most two attempts
  per scan, ordered progress after recovery and zero duplicate tool or model
  calls. Require zero deliveries after terminal failure, even if a late reply
  arrives. The [evaluation client](../../tests/scanners/worker.ts) rejects
  overlapping requests and does not test queue recovery.
- In [#20][packages], test both packages outside the checkout. In the
  [installed host](0010-opencode-tests.md), verify sharing within a location,
  isolation across locations, restart and unload. Measure bursts, sustained
  memory use and aggregate memory across locations.

[detection]: https://github.com/nb-99/gategoblin/issues/7
[comparison]: https://github.com/nb-99/gategoblin/pull/29
[startup]: https://github.com/nb-99/gategoblin/issues/10
[costs]: https://github.com/nb-99/gategoblin/pull/30
[stable]: https://github.com/nb-99/gategoblin/issues/32
[helper]: https://github.com/nb-99/gategoblin/issues/31
[results]: https://github.com/nb-99/gategoblin/pull/33
[adapter]: https://github.com/nb-99/gategoblin/issues/14
[packages]: https://github.com/nb-99/gategoblin/issues/20

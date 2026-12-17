---
status: superseded
date: 2026-12-17
---

# Reuse one Betterleaks helper per active plugin instance

Superseded by [MADR 0014](0014-lazy-re2.md). It changes the regex engine
and carries forward the helper lifecycle, failure policy and targets.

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
- In-process native bindings avoid pipe transfers but tie packaging to the
  host runtime. A native crash could bring down the OpenCode server.
- A persistent Go helper reuses the upstream redactor. Both engines matched
  all 12 expected outcomes in [#31][helper]. Go's standard library had lower
  routine p95 latency and peak memory than RE2 on both measured hosts.
- A server-wide helper could save memory, but couples the lifetime and
  recovery of otherwise independent plugin instances.

## Decision outcome

Pin Betterleaks 2.0.3 and reuse its Go redactor with the standard library's
regular expression engine.

Each [plugin setup](0002-plugin.md) creates one instance that owns one helper
and queue. OpenCode 2.5.0 scopes [plugin instances][scope] to a [location][key]:
the normalized directory and optional workspace ID. All sessions using that
instance share its helper. On unload, stop it and reject pending requests.

Use private, length-prefixed stdin and stdout pipes. Validate each
reply against the current helper and request. Disable external validation
and analysis. Ignore workspace rules. Apply [fixture trust](0012-disclosure.md)
in GateGoblin only after a successful scan.

On every start, verify that the helper redacts a synthetic marker and preserves
benign text exactly. If launch or readiness fails, keep protection active and
block affected deliveries. Retry startup with bounded backoff while the plugin
is loaded. Initial startup and replacement use the same recovery loop.

The plugin owns an in-memory queue bounded by request count and bytes.
Process one scan at a time in arrival order. Reject excess requests without
displacing waiting callers. Never persist the queue.

1. If the helper exits, exceeds its attempt timeout or returns an invalid
   reply, discard its output and replace it. Keep waiting requests in order.
2. An attempt timeout ends only that attempt. After readiness checks pass,
   retry the interrupted scan once on the same input if the request is still
   pending. Cancellation or the caller's original deadline ends the request,
   even during queuing, recovery or retry. Discard any late reply.
3. If the retry fails, withhold that request. Resume the queue with a healthy
   helper. A finding is a successful scan and does not trigger a retry.

Under [MADR 0005](0005-failures.md), recovery alone never permits delivery.
A pending request requires a successful, validated scan. Once GateGoblin
reports failure to the caller, the content stays withheld. Only the scan can
retry. GateGoblin never repeats a tool or model call during recovery.

## Consequences

Each active instance consumes memory. A large scan or restart can delay other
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
  The [Linux trace](../../tests/scanners/cli.ts) observed no `connect`,
  `sendto`, `sendmsg` or `sendmmsg` calls. Other system calls and direct
  macOS traffic remain unverified. Test trusted fixtures beside unrelated
  findings.
- In [#14][adapter], restore a missing helper without reloading the plugin.
  Interrupt a scan with other callers waiting. Test one crash, repeated
  crashes, malformed replies, failed readiness, cancellation and overload.
  Verify that an attempt timeout permits a retry before the caller's deadline
  and that expiry prevents delivery. Require one outcome per caller, at most
  two attempts per scan, ordered progress after recovery and zero duplicate
  tool or model calls. Require zero deliveries after terminal failure, even if
  a late reply arrives. The [evaluation client](../../tests/scanners/worker.ts) rejects
  overlapping requests and does not test queue recovery.
- In [#20][packages], test both packages outside the checkout. In the
  [installed host](0010-opencode-tests.md), verify that two sessions at one
  location share a helper and a distinct location gets its own instance and
  helper. Test restart and unload. Measure bursts, sustained memory use and
  aggregate memory across instances.

[detection]: https://github.com/nb-99/gategoblin/issues/7
[comparison]: https://github.com/nb-99/gategoblin/pull/29
[startup]: https://github.com/nb-99/gategoblin/issues/10
[costs]: https://github.com/nb-99/gategoblin/pull/30
[stable]: https://github.com/nb-99/gategoblin/issues/32
[helper]: https://github.com/nb-99/gategoblin/issues/31
[results]: https://github.com/nb-99/gategoblin/pull/33
[scope]: https://github.com/anomalyco/opencode/blob/v2.5.0/packages/core/src/plugin.ts#L317
[key]: https://github.com/anomalyco/opencode/blob/v2.5.0/packages/core/src/location-service-map.ts#L67-L76
[adapter]: https://github.com/nb-99/gategoblin/issues/14
[packages]: https://github.com/nb-99/gategoblin/issues/20

---
status: accepted
date: 2026-12-22
---

# Expand one complete model request at a time

## Context and problem statement

In [#52](https://github.com/nb-99/gategoblin/issues/52), five simultaneous
requests built five sets of views before the helper could finish one. A
short scan's timer could run late before the scanner recorded any wait.

## Decision drivers

Bound memory and time to delivery. Keep HTTP streams independent. Preserve
the [single helper and scanner queue](0014-lazy-re2.md).

## Considered options

- Eager preparation overlaps work but blocks the event loop during bursts.
- Serializing reads lets a stalled stream block unrelated requests.
- Serialize expansion after reading. Other scans can run between model
  requests, but a small model request may wait for a large one.

## Decision outcome

Use one preparation slot per plugin instance. Count raw HTTP bodies and
WebSocket frames against the same 32 requests and 32 MiB from first read
through verification. Take the slot in order of complete input and keep it
through the initial scan, any rewrite and verification. Preserve the
original deadline and remove cancelled waiters. Keep the scanner's own byte
and count limits on expanded inputs.
[MADR 0022](0022-scannable-content.md) raises the raw request and queue bounds
to 32 MiB per request and 128 MiB across up to 32 queued requests for base64
media payloads while keeping the 8 MiB scanner text budget.

## Consequences

Only one model request holds expanded views. A waiting model request has
not entered the scanner FIFO. Its wait is outside [scanner timing](0015-scan-timing.md).
A refusal before submission produces no scanner timing for that wait.
The slot does not reserve scanner capacity or change its retry order.

## Confirmation

Use the [runtime tests](../../tests/scanner-runtime.test.ts) to hold a request,
cancel a waiter and complete a short scan. Require the remaining requests
to arrive with their expected contents. Compare peak client memory, burst
delivery counts, timer delay and short-scan wall time with the
[manual benchmark](../../CONTRIBUTING.md#measure-outgoing-screening).

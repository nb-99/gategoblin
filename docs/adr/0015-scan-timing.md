---
status: accepted
date: 2026-12-17
---

# Measure how long one scan blocks another

## Context and problem statement

A 2 ms scan might wait 100 ms behind one request, many smaller requests or
a helper restart. Total latency cannot distinguish these cases. How often
does a single scan delay a shorter one in the [shared queue](0014-lazy-re2.md)?

## Decision drivers

Measure delays across sessions without identifying sessions, retaining
content or adding storage work to the screening path.

## Considered options

- Separate latency histograms lose the relationship between a scan and its wait.
- Keeping a trace of every request by default changes the [diagnostics policy](0009-diagnostics.md).
- One timing record per logical request preserves that relationship. Bounded
  local history lets operators investigate delays across restarts when enabled.

## Decision outcome

The [adapter](https://github.com/nb-99/gategoblin/issues/14) uses a monotonic
clock and emits one terminal record per request, including cancellations and
failures. Record the outcome, attempt count and these durations:

- **Queue time:** time waiting for a turn, excluding readiness and recovery.
- **Scan time:** time spent on the request's own attempts, including pipe
  transfers. Count a retry in the same record. Zero attempts means no scan ran.
- **Recovery time:** time waiting for initial readiness or helper replacement.
- **Largest blocker:** the most queue time spent behind any one earlier
  request's active attempts. Count only the overlap with this request's wait.
  This is part of queue time, not an additional delay.

Record how many nonempty fields the helper finished checking. Count each
field once per request, including partial work. Retries and the combined
verification pass add no extra fields. A field-limit rejection records zero
fields and zero attempts. This lets operators compare batch size with scan
time without recording field names or values.

Keep records in memory by default. Require explicit opt-in for bounded local
history. Persist no payloads, paths or session identifiers. For [#12](https://github.com/nb-99/gategoblin/issues/12),
keep at most 90 days or 1,000,000 records per instance, whichever limit
comes first. Use a wall-clock timestamp for expiry, separate from durations.

## Consequences

Operators can count the affected requests without reconstructing a session.
Timing cannot identify the input that caused a delay. Drop metrics rather than
delay screening or change a decision if storage is slow or unavailable.

## Confirmation

With a controlled clock, queue a 2 ms scan for the last 100 ms of a longer
scan. Expect a 100 ms largest blocker. Repeat behind ten 10 ms scans and
expect 10 ms. A 100 ms restart alone contributes only to recovery time.

For example, among completed scans taking at most 5 ms, report the fraction
that waited at least 25 ms behind one request. Report incomplete observations
separately. Verify cancellation, expiry and retry accounting. Test that the
default writes no history and that opted-in history respects both limits.

To relate scan time to batch size, check the [field count](../../CONTRIBUTING.md#inspect-scan-timing)
on the same record. In the [retry test](../../tests/scanner-service.test.ts),
two completed fields followed by a shorter failed retry still count as two.

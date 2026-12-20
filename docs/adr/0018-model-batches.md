---
status: accepted
date: 2026-12-20
---

# Confirm model request fields as one batch

## Context and problem statement

In [#52](https://github.com/nb-99/gategoblin/issues/52), screening a marked
HTTP request after 810 reads took 6,522 helper exchanges. Each field crossed
the pipe separately and again in the joined text. An edit repeated both
steps. How can we reduce this work without losing contextual findings?

## Decision drivers

Preserve [exact ranges](0016-finding-ranges.md), literal repeats, current
fixture trust and failure handling. Limit delays to other callers. Count
only work the plugin can confirm.

## Considered options

- Separate replies confirm progress field by field but delay other requests.
- Send one batch with progress updates. This preserves partial counts but
  requires the client to handle intermediate replies during cancellation
  and helper replacement.
- Confirm the batch once. This loses partial counts if the helper stops.

## Decision outcome

Send one `gategoblin/2` frame per pass with field lengths and the text
joined with line feeds. The helper must find every standalone range at the
same offset in the joined scan. Otherwise it rejects the batch. The plugin
checks field boundaries and applies fixture trust to the complete reply.

When verifying an edit, allow the same helper to skip a standalone check
once for identical text that had no findings before trust. Rebuild every
view and repeat the joined scan. A replacement helper or another provider
attempt starts from scratch.

For [scan timing](0015-scan-timing.md), count only nonempty standalone
checks confirmed by a complete, validated reply. A rejection confirms only
the fields up to the position the helper reports. Reused checks and
interrupted attempts add nothing. Keep one reply per batch so cancellation
and helper replacement do not need to handle progress messages.

## Consequences

Ship the helper and plugin together. Keep the existing byte limits. If both
attempts end without a valid reply, `fieldsScanned` is zero even when the
helper finished some checks. The attempt count and timings still show the
work spent on the request.

## Confirmation

Compare each pass with separate scans in the [runtime tests](../../tests/scanner-runtime.test.ts).
Require identical decisions and fields. Verify retries and replay at the
[provider](../../tests/host/requests.test.ts). Reject a lost standalone
range without stopping the [helper](../../helper/main_test.go).

In the [service tests](../../tests/scanner-service.test.ts), interrupt both
attempts. Expect two attempts, zero confirmed fields and delivery of the
next clean request. In the runtime tests, check that a cumulative limit
rejection counts the two completed nonempty fields in one attempt.

Run the [benchmark](../../CONTRIBUTING.md#measure-outgoing-screening) on
both platforms. Expect one exchange for a clean request and two for an
edited request without retries. Compare `full` and `marked` to isolate the
effect of reusing clean standalone checks.

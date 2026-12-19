---
status: proposed
date: 2026-12-19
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

Propose one `gategoblin/2` frame per pass. Send field lengths and the text
joined with line feeds. The helper must find every standalone range at the
same offset in the joined scan. Otherwise it rejects the batch. The plugin
checks field boundaries and applies fixture trust to the complete reply.

When verifying an edit, allow the same helper to skip a standalone check
once for identical text that had no findings before trust. Rebuild every
view and repeat the joined scan. A replacement helper or another provider
attempt starts from scratch.

## Consequences

Ship the helper and plugin together. Keep the existing byte limits. For
model batches, refine [partial accounting](0015-scan-timing.md): count
nonempty standalone checks only after a complete reply. On overflow, stop
and report how far the helper got. Reused checks and interrupted batches
add zero. A zero count can accompany substantial scan time. Keep per-field
accounting for separate exchanges.

## Confirmation

Compare each pass with separate scans in the [runtime tests](../../tests/scanner-runtime.test.ts).
Require identical decisions and fields. Verify retries and replay at the
[provider](../../tests/host/requests.test.ts). Reject a lost standalone
range without stopping the [helper](../../helper/main_test.go).

Run the [benchmark](../../CONTRIBUTING.md#measure-outgoing-screening) on
both platforms. Expect one exchange for a clean request and two for an
edited request without retries. Compare `full` and `marked` before deciding
whether the smaller verification saving justifies the reuse rule.

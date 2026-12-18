---
status: accepted
date: 2026-12-18
---

# Screen the arguments OpenCode supplies at the tool hook

## Context and problem statement

OpenCode can [repair input](https://github.com/anomalyco/opencode/blob/v2.5.0/packages/core/src/plugin/tool-input-repair.ts)
before `execute.before` and [decode it](https://github.com/anomalyco/opencode/blob/v2.5.0/packages/core/src/tool/runtime.ts#L88-L97)
afterward. It can convert `"true"` to `true` or drop an undeclared `dryRun`
field. Should GateGoblin enforce identical arguments across those steps?

## Decision drivers

Protect secrets without duplicating host validation or disabling useful repairs.
Never execute a [redacted substitute](0005-failures.md).

## Considered options

- Disable repair and restrict schemas to decoders known to preserve arguments.
  This rejects clean calls and depends on host internals.
- Screen the input available at the hook and let OpenCode own normalization.
  This limits what GateGoblin can verify.

## Decision outcome

For [tool screening](0011-screening.md), check the arguments supplied to
`execute.before`. Block the call if screening fails or finds a secret.
Otherwise let OpenCode handle validation and execution. GateGoblin does not
check that the original, repaired and executed arguments are identical.

## Consequences

OpenCode can change a clean call. Values removed before the hook or created
by a later decoder are outside this check. Screen results and outgoing model
requests independently. Revisit the boundary if OpenCode exposes a hook
between decoding and execution.

## Confirmation

In the [installed tests](../../tests/host/tools.test.ts) for [#17](https://github.com/nb-99/gategoblin/issues/17),
leave repair enabled. Verify a clean repaired call reaches the tool once and
a secret exposed by repair stops execution. Verify a clean input can pass
through a transforming decoder and a flagged input cannot reach the tool.

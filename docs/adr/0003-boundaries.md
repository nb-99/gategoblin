---
status: accepted
date: 2026-12-15
---

# Make module boundaries executable

## Context and problem statement

A helper that imports the reviewer can make secret protection depend on
optional review without an obvious direct import.

## Decision drivers

Catch accidental coupling before merge. Make policy tests independent of
OpenCode, filesystem state and external services.

## Considered options

- Check import strings with lint rules and rely on code review for aliases.
- Check resolved dependencies and reachability with
  [dependency-cruiser](https://github.com/sverweij/dependency-cruiser).

## Decision outcome

Keep protection and review decisions pure. Neither core may depend on the
other or on adapters, even through a helper or a type-only import. Wire
adapters at the plugin entry point and pass dependencies through plain
TypeScript functions and interfaces. Only the OpenCode adapter may import
the SDK in production.

Use [dependency-cruiser](../../.dependency-cruiser.mjs) to check the resolved
graph, reject cycles and prevent production code from importing tests. Keep
all Node and Bun built-ins out of both cores, including deterministic utilities
such as `node:path`. Use [ESLint](../../eslint.config.mjs) to catch runtime
access through restricted globals and `import.meta` outside adapters.

## Consequences

Strict boundaries keep the cores portable but also exclude pure runtime
utilities. Revisit a specific restriction when a concrete use case would
otherwise require a needless wrapper. The graph cannot prove that an injected
model client screens requests. Test that behavior at the receiving endpoint.

## Confirmation

Run `just architecture lint` on the checkout. The [boundary test](../../tests/architecture.test.ts)
also runs both checks on a temporary project. SDK and runtime access in the
OpenCode adapter must pass. Each forbidden dependency must fail, including a
type-only path through a helper. Lint must reject console output and runtime
access through `globalThis` or `import.meta` in the core.

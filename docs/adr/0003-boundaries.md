---
status: proposed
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

Propose graph checks with the first TypeScript modules. Compose adapters at
the entry point. Keep the protection and review cores independent of adapters
and each other. Reserve Node and Bun built-ins for use outside the cores.
Only the OpenCode adapter may import the SDK in production. Reject cycles
and production imports of tests.

## Consequences

The graph adds a check to maintain. It cannot prove that an injected model
client screens requests. Test that behavior at the receiving endpoint.

## Confirmation

Run `just architecture lint` on the checkout. The [boundary test](../../tests/architecture.test.ts)
also runs both checks on a temporary project. SDK and runtime access in the
OpenCode adapter must pass. Each forbidden dependency must fail, including a
type-only path through a helper. Lint must reject console output and runtime
access through `globalThis` or `import.meta` in the core.

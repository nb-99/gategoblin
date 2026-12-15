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
and each other. Only adapters may import the OpenCode SDK. Reject cycles and
production imports of tests.

## Consequences

The graph adds a check to maintain. It cannot prove that an injected model
client screens requests. Test that behavior at the receiving endpoint.

## Confirmation

Show that a legal adapter import passes. Introduce a temporary indirect
protection-to-review import via a helper and a direct SDK import in the core.
Both must fail the same check locally and in CI. Remove the violations.

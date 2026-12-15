---
status: proposed
date: 2026-12-15
---

# Separate development tools from the installed plugin

## Context and problem statement

A package that works from a checkout may rely on development dependencies
or a runtime API absent from the OpenCode installation.

## Decision drivers

Keep local and CI checks reproducible. Support Nix deployments and a standard
package install. Typecheck source and tests with strict TypeScript.

## Considered options

- npm has a simple single-package workflow and mature Nix integration.
- pnpm isolates dependencies and shares storage across projects.
- Bun can install and test with one tool but ties both tasks to one runtime.

## Decision outcome

Propose a pinned Nix shell and `just` recipes. Trial pnpm with one frozen
lockfile and Bun for tests. Keep host-facing code portable. Use npm instead
if pnpm complicates reproducible Nix packaging. Include the official plugin
SDK in the trial so the checks exercise its real dependency tree.

## Consequences

Separate tools let us test the actual host independently but add versions to
maintain. A successful Bun test run does not prove installability. TypeScript
checks SDK usage but skips declaration-file checks because `@opencode/ai`
2.5.1 has incompatible optional `usage` fields. On SDK upgrades, retry
`node_modules/.bin/tsc --skipLibCheck false`.

## Confirmation

Install from a clean checkout twice without lockfile drift. Typecheck source
and tests, including unchecked indexing and exact optional properties. Load
the packed plugin outside the checkout as described in [0010](0010-opencode-tests.md).

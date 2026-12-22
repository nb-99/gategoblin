---
status: accepted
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

Development tools:

- npm has a simple single-package workflow and mature Nix integration.
- pnpm isolates dependencies and shares storage across projects.
- Bun can install and test with one tool but ties both tasks to one runtime.

Distribution formats:

- TypeScript source avoids a build step but requires host transpilation.
- Compiled JavaScript preserves module boundaries and uses standard imports.
- A bundle can reduce installed dependencies but adds a bundler and makes
  the shipped code harder to inspect.

## Decision outcome

Use the [pinned Nix shell](../../flake.nix) and [just recipes](../../justfile)
for development and CI. Manage JavaScript dependencies with pnpm and one
frozen lockfile. Typecheck source and tests with strict TypeScript and run
tests with Bun. Reconsider npm for dependency management if pnpm materially
complicates reproducible Nix builds.

Distribute compiled, unbundled JavaScript using ECMAScript modules (ESM).
Keep runtime dependencies explicit and exclude development tools from the
installed plugin. Support both a standard npm package and declarative Nix
installation. The npm installation must work without Nix or the development
shell. Decide how to distribute the scanner after its [evaluation](0007-scanner.md).

## Consequences

Compilation adds a build step but avoids relying on the host to transpile
TypeScript. Each emitted import must resolve from the installed package.
A successful Bun test run does not prove installability. TypeScript
checks SDK usage but skips declaration-file checks because `@opencode/ai`
2.5.1 has incompatible optional `usage` fields. On SDK upgrades, retry
`node_modules/.bin/tsc --skipLibCheck false`.

## Confirmation

Install from a clean checkout twice without lockfile drift. Typecheck source
and tests, including unchecked indexing and exact optional properties.

Before publishing, install the actual npm tarball outside the checkout with
development dependencies omitted. Verify that OpenCode loads the compiled
entry point using the [host matrix](0010-opencode-tests.md). Repeat the load
test with the Nix package and verify reproducible builds from pinned inputs.
The Nix flake package (`nix/package.nix`) now checks reproducible builds and
OpenCode 2.5.0 loading via `just verify-nix`; portable npm packaging and the
full host-matrix lifecycle checks remain tracked under
[#20](https://github.com/nb-99/gategoblin/issues/20).

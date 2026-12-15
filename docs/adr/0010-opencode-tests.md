---
status: proposed
date: 2026-12-15
---

# Test the installed plugin in a real OpenCode server

## Context and problem statement

Mock hooks cannot establish which requests the host actually sends or what
it stores. A linked checkout can also hide missing files in a release.

## Decision drivers

Verify each compatibility claim at the destination without real accounts,
external model traffic or dependencies on a developer's running server.

## Considered options

- Test mocked hooks only. This is fast but assumes host behavior.
- Keep fast unit tests and add isolated, installed-package integration tests.

## Decision outcome

Propose the second option. Pack the [server plugin][plugin] and install it in
a fresh project outside the checkout. Start an isolated OpenCode server with
temporary config, data and cache directories and a local fake provider. Use
synthetic markers. Run on Linux and macOS against the minimum supported and
current pinned V2 versions. Define the minimum from evidence.

## Consequences

This adds slower CI and host pins. Start with one prompt and one tool result
before extending the matrix. Report missing coverage as unsupported.

## Confirmation

| Exercise | Inspect |
| --- | --- |
| Clean install, start, reload, stop | The packaged entry loads once per lifecycle with no checkout dependencies. |
| Prompt, attachment, tool result and error | Inspect the actual provider request and stored history separately. |
| Title, compaction, auxiliary and reviewer calls | Each final payload excludes the marker and preserves benign text. |
| HTTP and WebSocket streams | Split a marker between chunks. Check displayed and persisted replies separately. |
| Scanner timeout or malformed output | No unchecked payload reaches the provider. No raw fixture enters diagnostics. |
| Review off, observe or unavailable | Protection remains active and review sends no permission reply. |
| Approval once, refusal and changed target | Only the unchanged, authorized request receives one approval. |

Include a benign control request that must arrive. A disconnected test server
must fail the test. Record the host version, OS and covered paths without raw
payloads. Require the corresponding cases before advertising a capability.

[plugin]: https://opencode.ai/docs/build/plugins/

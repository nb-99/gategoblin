---
status: accepted
date: 2026-12-16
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

Keep fast unit tests. Require an installed-host test for each protection path
before claiming support. Only a test at the destination can show what the host
actually delivered or stored.

Install the packaged [server plugin][plugin] in a fresh project outside the
checkout. Start a real OpenCode server with temporary config, data and cache
directories. Use the real scanner, controlled tools, synthetic markers and a
local fake provider. Test the [distribution artifacts](0004-toolchain.md) on
Linux and macOS against the minimum supported and current pinned V2 versions.
Determine the minimum from passing tests.

## Consequences

The host matrix adds CI time and versions to maintain. Start with one prompt
and one tool result. Report unverified paths as unsupported.

## Confirmation

| Exercise                                        | Inspect                                                                                                           |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Clean install, start, reload, stop              | The packaged entry loads once per lifecycle with no checkout dependencies.                                        |
| Prompt and attachment                           | Inspect the actual provider request and stored history separately.                                                |
| Tool arguments                                  | Capture what the tool executed. Verify that an action requiring revision never runs.                              |
| Tool results and errors                         | Split markers across chunks. Check display, storage and subsequent model requests separately.                     |
| Title, compaction, auxiliary and reviewer calls | Each final payload excludes the marker and preserves benign text.                                                 |
| HTTP and WebSocket delivery                     | Capture each transport independently, including retries.                                                          |
| [Assistant text and reuse](0011-screening.md)   | A split marker survives display and storage but is absent from the next provider request.                         |
| Missing scanner, timeout or malformed output    | No unchecked payload reaches the provider. No raw fixture enters diagnostics. Verify recovery with a new request. |
| Review off, observe or unavailable              | Protection remains active and review sends no permission reply.                                                   |
| Approval once, refusal and changed target       | Only an unchanged request that meets the [review criteria](0008-review.md) receives one approval.                 |

For each redaction case, verify that benign text from the same payload arrives
without the marker. A disconnected test server must fail the test. Record the
host version, OS and covered paths without raw payloads.

[plugin]: https://opencode.ai/docs/build/plugins/

---
status: proposed
date: 2026-12-15
---

# Screen at admission and at final delivery

## Context and problem statement

Editing outgoing context cannot repair stored history. Admission cannot see
content added later, such as tool results or a generated session title.

## Decision drivers

Protect each supported destination while preserving useful nonsecret text.

## Considered options

- Screen only provider HTTP requests.
- Combine admission and tool hooks with checks at each final destination.

## Decision outcome

Propose the second option. Map each source and destination to a verified
[OpenCode hook](https://opencode.ai/docs/build/plugins/server/) or adapter.
Test HTTP and WebSocket paths independently. Treat unsupported paths as gaps.

## Consequences

Multiple checks add latency. Streaming may need bounded buffering or withholding
until a complete value is available. Avoid silently changing executable input.

## Confirmation

Use the [host matrix](0010-opencode-tests.md) to compare persisted history,
displayed text and captured requests. A value split across chunks must never
appear at a protected destination. Record latency and memory use.

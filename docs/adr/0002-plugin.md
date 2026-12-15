---
status: proposed
date: 2026-12-15
---

# Ship one server plugin with independent capabilities

## Context and problem statement

The optional reviewer makes model requests of its own. A separate plugin
cannot assume another plugin sanitized those requests first.

## Decision drivers

Protect every reviewer request. Keep protection useful with review disabled.

## Considered options

- Two installable plugins with independent screening contracts.
- One package with separate protection and review modules.

## Decision outcome

Propose one `gategoblin` server entry point using the official
[@opencode/plugin](https://opencode.ai/docs/build/plugins/) API. Register
protection first. Give the reviewer a screened model interface. Default review
to off. Reconsider splitting if independent installation becomes necessary.

## Consequences

One package simplifies setup but shares a process and release schedule.
Registration order alone cannot protect a direct model call.

## Confirmation

Verify protection with review disabled, enabled and failing to initialize.
Capture the final reviewer request and check for unredacted fixture markers.

---
status: accepted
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

Ship one `gategoblin` server plugin using the official
[@opencode/plugin](https://opencode.ai/docs/build/plugins/) API. Secret
protection is mandatory whenever the plugin is loaded. Permission review
is optional and off by default. There is no review-only mode.

Initialize protection first. Give the reviewer a model client that screens
every request before delivery. This keeps reviewer requests protected without
depending on the installation order of separate plugins. If the reviewer fails
to initialize, protection stays active.

## Consequences

One package simplifies setup. Both capabilities share a process and release
schedule. Revisit packaging if they need independent installation.

## Confirmation

In the [installed-plugin test](0010-opencode-tests.md), verify protection with
review disabled, enabled and failing to initialize. The default configuration
must send no reviewer requests. With review enabled, verify that the provider
receives the benign parts of a reviewer request without the secret marker.

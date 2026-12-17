---
status: accepted
date: 2026-12-15
---

# Separate content protection from execution authority

## Context and problem statement

A permitted pull request read can return a secret in a diff. Permission to
read the diff says nothing about sending its contents to a model.

## Decision drivers

Protect model traffic consistently across platforms. Let authenticated
tools work without teaching the plugin about every credential store.

## Considered options

- Build process isolation and credential management into GateGoblin.
- Require a verified external sandbox before enabling content protection.
- Support standalone content protection and let deployments enforce isolation.

## Decision outcome

GateGoblin screens model-bound content without requiring an external sandbox.
It can optionally review eligible permission requests. OpenCode owns static
permissions. GateGoblin cannot override a denial or grant service access.

The deployment controls process isolation, filesystem and network access,
and credential delivery. Operators can require a sandbox independently of
the plugin. This keeps screening portable across different execution environments.

## Consequences

Users can adopt secret protection before choosing an isolation provider.
Standalone operation does not limit what a tool can read or where it can
send data directly. A scanner cannot establish that a document is safe to share.

## Confirmation

In the [installed-plugin test](0010-opencode-tests.md), start OpenCode without
an external sandbox. Permit a tool to read a synthetic fixture. Verify that
the provider receives the benign text without the secret marker. With review
enabled, verify that a tool denied by OpenCode never runs.

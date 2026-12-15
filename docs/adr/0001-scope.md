---
status: proposed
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

- Own process isolation, credential routing and model protection together.
- Screen content and review eligible requests inside OpenCode. Delegate
  containment and credentials to the deployment.

## Decision outcome

Propose the second option. OpenCode owns static permissions. GateGoblin
can narrow a decision but cannot override a denial or grant service access.

## Consequences

The plugin is portable. Operators still need an execution boundary. A
scanner cannot establish that a document is safe to share.

## Confirmation

In a controlled integration, permit the read, screen the returned fixture and
verify the model never receives its marker. A denied action must stay denied
with review enabled. Document which protections depend on the deployment.

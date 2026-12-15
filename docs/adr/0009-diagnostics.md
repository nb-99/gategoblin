---
status: proposed
date: 2026-12-15
---

# Keep routine diagnostics free of payloads

## Context and problem statement

An error can repeat the same content that screening was meant to withhold.
Reviewers still need enough information to explain a decision.

## Decision drivers

Support troubleshooting and evaluation without accumulating sensitive data.

## Considered options

- Log full inputs and outputs for replay.
- Retain only selected metadata and reproduce failures with synthetic data.

## Decision outcome

Propose a fixed event schema for outcome, reason code, timing and usage.
Exclude raw exception text, paths, prompts, arguments, model answers and tool
results. Default to no persistent plugin log. Define retention before enabling
any persistent sink.

## Consequences

Some failures require a separate reproduction. Operators can still measure
latency and how often requests return to the user.

## Confirmation

Insert distinct markers into each input and error channel. Inspect serialized
events, failure notices and test reports. Only approved fields may survive,
with no markers in any field. Confirm the reason code explains the outcome.

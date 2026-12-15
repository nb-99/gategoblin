---
status: proposed
date: 2026-12-15
---

# Judge risk and user authorization independently

## Context and problem statement

A request to commit does not authorize a push. Explicit consent does not
make an irreversible action low risk.

## Decision drivers

Reduce unnecessary prompts without increasing unsafe approvals. Preserve
refusals and invalidate stale evidence.

## Considered options

- Keep the existing multi-score reviewer or use static permissions alone.
- Apply a deterministic decision table to separate risk and consent judgments.

## Decision outcome

Propose comparing the table against both baselines offline. Exclude human-only
requests before inference. Recheck action, target and instructions immediately
before approving once. Never treat a summary or tool result as user consent.

## Consequences

The decision is easier to explain but may lose distinctions. Observation
must record proposed outcomes without answering the permission request.

## Confirmation

Label paired cases for commit versus push, scratch versus checkout edits in a
read-only review, changed targets, revocation and missing history. Require zero
unsafe approvals on mandatory cases. Measure prompt rate, variance, latency and
cost. Verify observation mode before considering automatic approval.

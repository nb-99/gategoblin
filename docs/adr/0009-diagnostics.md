---
status: accepted
date: 2026-12-16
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
- Keep routine events limited to metadata and offer temporary, screened
  debugging for cases that are hard to reproduce.

## Decision outcome

Keep routine diagnostics in memory by default. Construct events from a fixed,
typed set of fields such as outcome, reason code, risk, authorization, timing
and usage. Exclude paths, prompts, commands, tool arguments and results, model
responses, exception text and stack traces. Show the user a concrete
[decision explanation](0008-review.md) without copying it into the event.

Require explicit opt-in for temporary debugging. Show diagnostic content only
after [screening](0011-screening.md). If screening fails, [withhold the
content](0005-failures.md). Never log raw payloads, even in debug mode.
Disable persistent plugin logging by default. Define what may persist and for
how long before implementing persistent storage.

## Consequences

Operators can measure latency and how often requests return to the user.
Metadata alone cannot reproduce every failure. Screened debug output can
still contain sensitive details that the scanner missed.

## Confirmation

Insert distinct markers into each input and error channel. Inspect serialized
events, failure notices and test reports. Only approved fields may survive,
with no markers in any field. Confirm the reason code explains the outcome
and that the default configuration writes no plugin log.

Enable temporary debugging. Verify that benign context appears without the
synthetic secret, that a scanner failure withholds the content and that debug
output stops when the mode ends.

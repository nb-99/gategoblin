---
status: proposed
date: 2026-12-15
---

# Evaluate one local scanner for repository and runtime use

## Context and problem statement

Repository checks flag staged changes or history. Runtime screening must
produce usable redacted text within a request's time budget.

## Decision drivers

Require offline detection, multiline support, predictable failure handling,
maintained rules and reproducible binaries on macOS and Linux.

## Considered options

- [Betterleaks V2](https://github.com/betterleaks/betterleaks) for both jobs.
- [Gitleaks](https://github.com/gitleaks/gitleaks) for repository checks and
  Betterleaks for runtime redaction while V2 stabilizes.

## Decision outcome

Propose evaluating a pinned Betterleaks V2 build first. Keep Gitleaks as a
comparison baseline. Decide separately for each job after the evaluation.
Disable external validation and analysis. Keep runtime rules independent of
untrusted workspace settings and repository fixture exceptions.

## Consequences

One engine reduces maintenance but shares blind spots. A prerelease requires
explicit upgrade tests and a known rollback version.

## Confirmation

Run both scanners on the same synthetic positive and negative corpus. Test
staged diffs and history separately from whole-text redaction. Require all
mandatory markers removed, benign control text preserved and zero outbound
requests. Compare false positives, startup cost and tail latency before choosing.

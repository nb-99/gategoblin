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

Trial pinned Betterleaks V2 for staged additions and Git history. Propose
evaluating it for runtime redaction against Gitleaks separately.
Disable external validation and analysis. Keep runtime rules independent of
untrusted workspace settings and repository fixture exceptions.

## Consequences

One engine reduces maintenance but shares blind spots. A prerelease requires
explicit upgrade tests. Gitleaks 8.30.1 is the repository rollback candidate.
Switching the hook and CI back to it has not been tested.

## Confirmation

Betterleaks 2.0.0-rc.23 and Gitleaks 8.30.1 both caught staged synthetic
GitHub and GitLab markers, ignored unstaged changes and found a marker deleted
in a later commit. The [hook and history test](../../tests/repository-hygiene.test.ts)
must reject staged markers, allow unstaged ones and report deleted markers
without printing their values. Coverage depends on scanner defaults, including
file exclusions. History checks cover text patches, not every binary blob.

For runtime use, require all mandatory markers removed, benign control text
preserved and zero outbound requests. Compare false positives, startup cost
and tail latency before choosing.

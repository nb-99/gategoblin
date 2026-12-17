---
status: accepted
date: 2026-12-16
---

# Evaluate runtime screening with a local CLI subprocess first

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

The runtime integration options have different operational costs. These are
estimates to guide the evaluation, not benchmark results.

| Criterion                      | CLI subprocess        | Persistent local process            | Native library integration |
| ------------------------------ | --------------------- | ----------------------------------- | -------------------------- |
| Implementation complexity      | Low                   | Medium                              | High                       |
| Startup overhead               | Per invocation        | Once per process                    | Once per library load      |
| Separate process from OpenCode | Yes                   | Yes                                 | Depends on integration     |
| Lifecycle management           | Simple                | Manage startup, health and restarts | Runtime-specific           |
| Packaging                      | Standalone executable | Executable and service setup        | Platform-specific bindings |
| Maintenance                    | Low                   | Medium                              | High                       |

## Decision outcome

Use pinned Betterleaks V2 for staged additions and Git history. For runtime
screening, evaluate Betterleaks V2 first, with Gitleaks as the comparison
baseline.

Start the evaluation with a CLI subprocess per scan. This measures screening
costs without first building a service or maintaining native bindings. Prefer
maintained upstream detection and redaction features. Revisit the integration
only if measurements show that process startup or execution overhead prevents
us from meeting the request budget.

The CLI missed the Linux budget. [MADR 0013](0013-betterleaks.md) replaces
the per-scan CLI with a persistent helper for runtime screening. Repository
checks still use the CLI.

Run detection locally with external validation and analysis disabled. Use
trusted deployment settings for runtime screening. Never inherit repository
rules or fixture exceptions into the runtime policy.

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

Betterleaks 2.0.3 passed the same repository hygiene checks during the
[upgrade to the stable release](https://github.com/nb-99/gategoblin/pull/34).

For runtime use, test both scanners on the same synthetic inputs and outputs,
including multiline values, structured data, fragmented streams, large contexts
and repeated requests. Require all mandatory markers removed, benign control
text preserved and zero outbound scanner requests. Verify the [failure policy](0005-failures.md)
with a missing scanner, timeouts and malformed results.

Compare missed detections, false positives, throughput, memory use and tail
latency on macOS and Linux. Measure startup separately from scanning time
before deciding whether to evaluate a persistent process or native bindings.

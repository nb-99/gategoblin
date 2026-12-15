---
name: gategoblin-engineering
description: >-
  Apply GateGoblin's ground rules before designing, changing or reviewing
  plugin code, tests, tooling or CI. Also use when scoping issues and milestones.
---

# GateGoblin engineering

## Start with a behavior

1. State the behavior, the boundary that owns it and an observable failure.
   Read the relevant code, tests and records in the repository's `docs/adr/`.
   Treat proposals as questions. For a consequential trade-off, use
   `gategoblin-madr` before building on the outcome.
2. For tracked work, follow `CONTRIBUTING.md` at the repository root. Link
   one verifiable issue to the milestone it advances. Put the rationale for
   a lasting decision in the record, and the work to deliver it in the issue.

## Make architectural quality an executable property of the repository

- Give each capability a small public interface. Wire dependencies at the
  plugin entry point. Keep decisions pure. Pass clocks, scanners and model
  calls in explicitly. Keep the OpenCode SDK, processes, files and network
  access in adapters.
- Express invalid dependencies as import rules. Check indirect paths too:
  protection must work without review, even through a shared helper. Use
  behavior tests for guarantees an import graph cannot establish.
- Validate external values once where they enter. Use strict TypeScript in
  source and tests. Represent outcomes as discriminated unions and handle
  every case. Explain any local suppression at its use site.
- Prefer a maintained dependency for established functionality. Explain its
  cost and the gap it fills. Add abstractions when a real use demands them.

## Check the security boundaries touched by the change

- Screen the final content sent to each model, including the reviewer. If
  screening fails, withhold the affected content. Preserve command semantics:
  ask the user to revise an unsafe action instead of rewriting it silently.
- Keep review optional and off by default. Human-only requests stay manual.
  Observation records outcomes without answering. Approval applies once to
  the unchanged action, target and instructions. Respect refusals. Leave the
  prompt with the user on stale, missing or ambiguous evidence or judge error.
- Use synthetic fixtures and local fakes. Record reason codes, timing and
  outcomes. Keep raw prompts, credentials and tool payloads out of diagnostics.
- Keep sandbox enforcement, credential brokering and host policy outside
  the plugin. Service privileges cannot be granted by a reviewer verdict.

## Finish with evidence

Exercise the affected boundary, including a working case and a failure case.
For a regression, show the test catches the old behavior. Run the relevant
repository checks and report gaps. Document limitations next to guarantees.
Remove superseded paths once their replacements pass. Keep unrelated changes
in separate conventional commits.

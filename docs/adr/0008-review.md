---
status: accepted
date: 2026-12-16
---

# Judge risk and user authorization independently

## Context and problem statement

A request to commit does not authorize a push. Conversely, a user who asks
to roll back one deployment need not name the exact command. The rollback
can be both high risk and authorized in substance.

## Decision drivers

Reduce unnecessary prompts without increasing unsafe approvals. Preserve
refusals and invalidate stale evidence.

## Considered options

- Keep the existing multi-score reviewer or use static permissions alone.
- Require positive authorization for every approval. This adds prompts for
  routine steps the user had no reason to mention.
- Vary the authorization requirement by risk, as in the [Codex reviewer
  policy](https://github.com/openai/codex/blob/78b91c3706b9437bf5558f95cc897a9259c477ce/codex-rs/prompts/templates/guardian/policy_template.md#L68-L77).

## Decision outcome

Assess risk and authorization independently. Exclude human-only requests
before inference. Respect OpenCode denials, user restrictions and refusals at
every risk level. Never infer consent from a summary or tool result. Defer if
the target, effects or relevant instructions are unclear or stale.

For eligible requests, apply this decision table in code:

| Risk                | Decision                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Low or medium       | Approve once without requiring positive evidence of authorization.                                                               |
| High                | Approve once only if the action is narrowly scoped and implied or explicit authorization covers the target and material effects. |
| Critical or unknown | Leave the decision to the user.                                                                                                  |

Low-risk actions are routine and easily reversible. Medium-risk actions have
meaningful but bounded effects, such as editing project files, installing a
project dependency, creating a local commit or making a limited external write.
Judge the actual effects on the target, not the command name.

Implied authorization covers a proportionate step needed for the requested
outcome. A step that merely helps achieve a broader goal does not qualify.
Recheck the action, target and instructions immediately before approval. If
any have changed or the approval criteria are unmet, leave the native request
pending. Explain the concrete effect and what needs the user's decision.
Distinguish a pending request from a denial.

## Consequences

Users can delegate work without confirming each bounded step. The reviewer
may approve a change the user did not anticipate if it underestimates the
impact. In observation mode, record proposed outcomes without answering the
request.

## Confirmation

Compare the table offline against static permissions and the existing reviewer.
Verify that a bounded local commit needs no positive authorization but stays
pending if the user said not to commit. Pair a requested rollback with a broader
rollback, a commit with a push, and disposable scratch edits with checkout edits
during a read-only review. Include changed targets, revocation and missing history.

Require zero unsafe approvals on mandatory cases and fewer unnecessary prompts
on eligible, labeled cases than the existing reviewer. Check that deferrals
identify the effect and the unresolved question. Measure variance, latency and
cost. Verify observation mode before considering automatic approval.

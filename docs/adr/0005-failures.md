---
status: accepted
date: 2026-12-16
---

# Withhold unscreened content and defer uncertain actions

## Context and problem statement

A scanner timeout leaves content unchecked. A reviewer timeout leaves a
permission request unresolved. The two failures need different handling.

## Decision drivers

Prevent unverified transmission and preserve the user's control of actions.

## Considered options

- Continue on failure to maximize availability.
- Stop the whole session on either failure.
- Stop only the affected transmission or automatic decision.

## Decision outcome

If screening fails, withhold the affected content. If the scanner is unavailable
at startup, keep the plugin active, report the failure without exposing the
content and block affected deliveries. Once the scanner recovers, screen each
new request normally. Never release previously unchecked content on recovery.

A completed scan that flags a value is a finding, not a scanner failure.
Redact findings in informational content. For any tool action, if redaction
would change its arguments, target or intended effect, withhold the action
and ask the user to revise it. Never execute a redacted substitute.
Whether to allow intentional disclosure after a successful scan remains an
[open screening question](0011-screening.md).

If review fails or screening obscures evidence needed for a decision, leave
the native permission request pending for the user. Without a user, withhold
approval. Approving an action does not authorize sending unscreened content.

## Consequences

Unrelated work can continue, but a scanner outage can interrupt model calls.
Treat any host path that cannot block affected deliveries as unsupported.
Deployments that require protection must disable those paths.
[MADR 0022](0022-scannable-content.md) narrows this failure policy to scannable
text; GateGoblin does not treat non-scannable media or normal host features as
screening failures.

## Confirmation

In the [installed-plugin test](0010-opencode-tests.md), start without a scanner,
then simulate a timeout and a malformed result. Verify zero affected deliveries.
Restore the scanner and verify that a new benign request reaches the provider
without restarting the session. Give a test tool a record identifier that
requires redaction. Verify that the tool receives neither the original nor a
modified request. Verify that unavailable review leaves a request pending
without a reply.

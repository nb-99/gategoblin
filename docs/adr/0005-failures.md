---
status: proposed
date: 2026-12-15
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

Propose withholding unscreened content and any command or upload whose
meaning would change after redaction. Defer to the user when review fails
or screening obscures the evidence. Without a user, withhold approval.

## Consequences

Unrelated work can continue. Unsupported host paths may need to be disabled
by the deployment if the plugin cannot stop them.

## Confirmation

Simulate a missing scanner, timeout and malformed result. Assert zero affected
deliveries. Simulate unavailable review and check the native request remains
pending with no automatic reply. Verify normal operation after recovery.

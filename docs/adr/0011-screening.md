---
status: accepted
date: 2026-12-16
---

# Screen assistant text when tools or model requests reuse it

Supersedes [MADR 0006](0006-screening.md).

## Context and problem statement

A model can show a code example in a reply or pass the same code to a tool.
Displaying the example, executing it and sending it to another model have
different consequences.

## Decision drivers

Protect tool execution and model requests while preserving streamed replies
and the exact text of generated examples.

## Considered options

- Screen every reply before display and storage. This can catch secrets in
  local history but may delay streaming or alter benign examples.
- Let ordinary replies stream unchanged. Screen their content when it becomes
  a tool input or part of an outgoing model request.

## Decision outcome

Do not scan ordinary assistant text for display or storage. Apply these checks
regardless of where the content originated:

- Screen user prompts and scannable inline text attachments at admission before
  storage or reuse, refined by [MADR 0022](0022-scannable-content.md) for
  deferred references and non-scannable content.
- Screen [tool arguments](0017-tool-input.md) before execution, including calls
  generated alongside assistant text. Screen tool results and errors before
  display, storage or reuse. Withhold unchecked fragments until screening can
  complete.
- Screen every assembled model request before transmission, including reused
  replies, retries, titles, compaction, auxiliary calls and permission review.

Apply the [failure policy](0005-failures.md) at each screening point. Verify
HTTP and WebSocket delivery independently. Treat unverified paths as unsupported.

Intentional disclosure of working credentials after a successful scan remains
open. Handle [nonfunctional fixtures](0012-disclosure.md) separately.
Permission to use a credential does not imply permission to send it to a model.

## Consequences

GateGoblin does not need to buffer ordinary replies. A secret in a reply can
appear on screen and remain in local history. Screening a later request cannot
remove it from either location.

## Confirmation

In the [installed-host tests](0010-opencode-tests.md), stream a synthetic
marker across reply fragments. Include a tool call in the same reply that
would change meaning after redaction. Verify that the displayed and stored
text is unchanged and the tool never executes. Reuse the text in a follow-up
request and verify that the provider gets the benign text without the marker.

The [auxiliary call tests](../../CONTRIBUTING.md#auxiliary-model-calls)
show that stateless `ctx.experimental.generate.text` skips the session
hooks. Callers must screen those requests before invoking the API.

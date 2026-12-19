# GateGoblin

Protect secrets at verified OpenCode hooks. Interpret provider messages and
tool calls according to the supported protocol. Screen logs, source code
and embedded documents as data, even when they resemble conversations.

Apply three principles to changes and review findings:

- **Protection:** Identify the supported workflow or deliberate input in the
  threat model. Verify that the secret cannot reach the protected destination.
- **Usability:** Pair each protection regression with an ordinary case that
  must still work. Check that the caller receives the expected result.
- **Proportionality:** Weigh the benefit against false refusals, latency and
  maintenance. Prefer a smaller fix or a documented limit over a new parser.

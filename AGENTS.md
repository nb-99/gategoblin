# GateGoblin

Before deciding what to implement, run `gategoblin-adr-check`. Apply it
to fixes and review suggestions too.

Protect secrets at verified OpenCode hooks. Interpret provider messages and
tool calls according to the supported protocol. Screen logs, source code
and embedded documents as data, even when they resemble conversations.

[GateGoblin owns coverage. Betterleaks owns detection.](docs/adr/0021-detection.md)
Send all relevant content and supported decoded representations to Betterleaks.
Honor its findings. Do not copy detector rules or invent alternate layouts
to elicit a match.

Apply three principles to changes and review findings:

- **Protection:** Check what reached Betterleaks. Verify that untrusted
  findings and unchecked content cannot reach the protected destination.
- **Usability:** Pair each protection regression with an ordinary case that
  must still work. Check that the caller receives the expected result.
- **Proportionality:** Weigh the benefit against false refusals, latency and
  maintenance. Prefer a smaller fix or a documented limit over a new parser.

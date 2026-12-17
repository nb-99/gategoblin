---
status: superseded
date: 2026-12-16
---

# Screen inputs and outputs at admission and final delivery

Superseded by [MADR 0011](0011-screening.md). Ordinary assistant text is no
longer screened for display or storage.

## Context and problem statement

Screening only the final request cannot repair stored history. Screening only
the original prompt misses later additions, such as tool results. A model
reply can itself contain a secret that subsequent requests would reuse.

## Decision drivers

Protect each supported destination while preserving useful nonsecret text.

Distinguish three uses of a flagged value:

- A tool needs a working credential to authenticate. The [deployment](0001-scope.md)
  supplies it to the tool. The model does not need the value.
- A model needs the exact text of a nonfunctional fixture to debug a parser.
- A user wants a particular model to see a working temporary credential.
  A test account or a short lifetime does not make a credential synthetic.

## Considered options

- Screen content only when it enters the session.
- Screen only the final requests sent to providers.
- Screen inputs and outputs as they enter the session and before delivery.

## Decision outcome

Screen both inputs and outputs. Check content on admission to protect session
history and again at delivery to catch anything added during assembly.

- Screen prompts and attachment content before storing or reusing them.
- Screen tool arguments before execution. Screen tool results and errors
  before display, storage or reuse as model context.
- Screen each assembled model request before transmission, including retries,
  title generation, compaction, auxiliary calls and permission review.
- Screen model replies, including streamed output, before display, storage
  or reuse. Never forward an unchecked fragment while awaiting more data.

Map each path to a verified [OpenCode hook](https://opencode.ai/docs/build/plugins/server/)
or adapter. Verify HTTP and WebSocket paths independently. Treat unverified
paths as unsupported.

Decide intentional disclosure separately from where screening runs. Only
consider disclosure after a successful scan. Neither permission to run a tool
nor consent to one model request implies consent to store the value or send
it to another destination. The [failure policy](0005-failures.md) still applies.

## Consequences

Multiple checks add latency. Streaming may need bounded buffering or withholding
until a complete value is available. Avoid silently changing executable input.
Once admission redacts a value, a later hook cannot recover it from history.
Any proposal for exact delivery must account for that constraint.

## Confirmation

Use the [host matrix](0010-opencode-tests.md) to compare persisted history,
displayed text, executed tool arguments and captured provider requests. Split
synthetic markers across chunks in tool results and model replies. Verify
that no unauthorized destination receives a marker, even transiently, and
that benign text still arrives. Use distinct synthetic markers for
tool authentication, fixture text and a simulated temporary credential. Check
retries, titles and summaries separately from the original model request.
Record latency and memory use.

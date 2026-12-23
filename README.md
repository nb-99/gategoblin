# GateGoblin

**Hoards secrets. Checks permissions. Has opinions.**

GateGoblin is an experimental OpenCode server plugin tested on OpenCode 2.6.7.
Per [MADR 0022](docs/adr/0022-scannable-content.md), GateGoblin screens all
scannable text that reaches its hooks without disabling normal OpenCode features
or rejecting non-scannable content. At
[prompt admission](CONTRIBUTING.md#prompt-admission) (`session.prompt`), it
screens prompts, inline text `data:` attachments, identifiers, mentions, URIs
and metadata, while passing non-text media (images, PDFs, audio, video, binary
payloads) and deferred references (`@file`, `@dir`, `/skill`, `media:`) through
for outgoing request screening. It screens both direct and Code Mode
[tool calls](CONTRIBUTING.md#tool-execution-and-results) at `execute.before` and
screens text blocks, inline text files and errors at `execute.after`, passing
non-text file blocks and empty results through untouched. OpenCode owns argument
repair and validation. Values created after the first hook are outside the input
check. Malformed or incomplete tool arguments can appear in parser errors that
bypass both hooks.

GateGoblin also screens [outgoing model requests](CONTRIBUTING.md#outgoing-model-requests)
on two tested text routes, including retries and [session calls for titles,
compaction and generation](CONTRIBUTING.md#auxiliary-model-calls), while skipping
base64 binary media payloads so large images and PDFs pass through without
exhausting the text scan budget. Stateless `ctx.experimental.generate.text`
skips these checks. Outgoing screening cannot remove content already displayed
or stored. Slash commands such as `/goal`, live tool progress, permission
previews and errors from earlier hooks remain outside these hooks.
There is no release yet.

## Two planned jobs for one goblin

The [single-plugin design](docs/adr/0002-plugin.md) requires secret protection
whenever GateGoblin is loaded. Permission review is off by default.

- **Protect secrets.** [Screen prompts, attachments, tool inputs and outputs,
  and outgoing model requests](docs/adr/0011-screening.md) locally. If a check
  fails, withhold the affected content.
- **Review permissions.** Optionally compare a pending action with what the
  user asked for. If the evidence is unclear, leave the decision to the user.

[Betterleaks decides what counts as a secret](docs/adr/0021-detection.md).
GateGoblin screens the supplied content and supported decoded forms. A
credential that Betterleaks misses can pass through.

The design lets ordinary assistant replies stream to the user and enter local
history unchanged. GateGoblin screens that text when a supported tool or model
request reuses it.

The design supports secret protection without an external sandbox. The
deployment controls process isolation and credential access. See the
[scope decision](docs/adr/0001-scope.md) and the
[OpenCode integration test plan](docs/adr/0010-opencode-tests.md).

## Flake package

This repository exports `packages.<system>.default` (`gategoblin`) for
`aarch64-darwin`, `aarch64-linux` and `x86_64-linux`, containing the compiled
ESM plugin and its paired `bin/gategoblin-scanner` helper. Reference
`${inputs.gategoblin.packages.${system}.default}` (or `file://${...}`) in
OpenCode's `plugins` list when consuming GateGoblin as a Nix flake input.

## Development

With Nix flakes enabled, run `nix develop -c just setup check` from the
repository root to install dependencies and Git hooks and run the checks.
See [Contributing](CONTRIBUTING.md) for the workflow and the
[decision index](docs/adr/README.md) for open design questions.

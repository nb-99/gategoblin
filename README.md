# GateGoblin

**Hoards secrets. Checks permissions. Has opinions.**

GateGoblin is an experimental OpenCode plugin in the design stage. It aims to
keep secrets out of model requests and help users decide which tool actions
to approve. There is no installable plugin yet.

## Two jobs for one goblin

The [single-plugin design](docs/adr/0002-plugin.md) requires secret protection
whenever GateGoblin is loaded. Permission review is off by default.

- **Protect secrets.** [Screen prompts, attachments, tool inputs and outputs,
  and outgoing model requests](docs/adr/0011-screening.md) locally. If a check
  fails, withhold the affected content.
- **Review permissions.** Optionally compare a pending action with what the
  user asked for. If the evidence is unclear, leave the decision to the user.

Ordinary assistant replies stream to the user and enter local history without
screening. GateGoblin screens that text if a tool or model request reuses it.

The design supports secret protection without an external sandbox. The
deployment controls process isolation and credential access. See the
[scope decision](docs/adr/0001-scope.md) and the
[OpenCode integration test plan](docs/adr/0010-opencode-tests.md).

## Development

With Nix flakes enabled, run `nix develop -c just setup check` from the
repository root to install dependencies and Git hooks and run the checks.
See [Contributing](CONTRIBUTING.md) for the workflow and the
[decision index](docs/adr/README.md) for open design questions.

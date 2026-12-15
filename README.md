# GateGoblin

**Hoards secrets. Checks permissions. Has opinions.**

GateGoblin is an experimental OpenCode plugin in the design stage. It aims to
keep secrets out of model requests and help users decide which tool actions
to approve. There is no installable plugin yet.

## Two jobs for one goblin

- **Protect secrets.** Screen content locally before a model sees it. If a
  check fails, withhold the affected content.
- **Review permissions.** Optionally compare a pending action with what the
  user asked for. If the evidence is unclear, leave the decision to the user.

Process isolation and credential access belong to the deployment. See the
[proposed boundaries](docs/adr/0001-scope.md) and the
[OpenCode integration test plan](docs/adr/0010-opencode-tests.md).

## Development

With Nix flakes enabled, run `nix develop -c just setup check` from the
repository root to install dependencies and Git hooks and run the checks.
See [Contributing](CONTRIBUTING.md) for the workflow and the
[decision index](docs/adr/README.md) for open design questions.

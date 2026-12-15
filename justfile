# Show the available tasks.
default:
    @just --list

# Run the same checks as GitHub Actions.
check: docs workflows nix

# Check the shipped documentation, including both project skills.
docs:
    rumdl check README.md CONTRIBUTING.md docs/adr .agents/skills

# Check event filters, action inputs and workflow expressions.
workflows:
    actionlint

# Verify formatting of the development shell.
nix:
    nixfmt --check flake.nix
    nix flake check --no-build --all-systems

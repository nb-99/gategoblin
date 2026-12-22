set shell := ["bash", "-euo", "pipefail", "-c"]

scan_flags := "--no-banner --redact --no-allow-signatures --validate=false --analyze=false"

# Show the available tasks.
default:
    @just --list

# Install locked dependencies and Git hooks for this checkout.
setup: install
    lefthook install

# Install locked dependencies without running package lifecycle scripts.
install:
    pnpm install --frozen-lockfile --ignore-scripts

# Stage and pack a host-specific test archive in a new directory.
pack output:
    mkdir -- {{quote(output)}}
    mkdir -p -- {{quote(output)}}/package/bin
    cp package.json LICENSE README.md {{quote(output)}}/package/
    node_modules/.bin/tsc -p tsconfig.build.json --outDir {{quote(output)}}/package/dist
    cp "$GATEGOBLIN_TEST_SCANNER" {{quote(output)}}/package/bin/gategoblin-scanner
    npm pack --offline --ignore-scripts --pack-destination {{quote(output)}} {{quote(absolute_path(output))}}/package

# Check additions from the Git index, including partially staged files.
scan-staged:
    git diff --cached --text --no-ext-diff --no-textconv --no-color --no-renames --src-prefix=a/ --dst-prefix=b/ | betterleaks stdin --git-diff {{scan_flags}}

# Scan patches and commit messages reachable from HEAD, including merges.
scan:
    betterleaks git . --revision=HEAD --include=merges,commit-messages {{scan_flags}}

# Run local repository checks (CI also runs verify-nix).
check: docs workflows nix scan typecheck lint fmt-check architecture test

# Typecheck application and test code together.
typecheck:
    node_modules/.bin/tsc --noEmit

# Find type-aware correctness problems.
lint:
    node_modules/.bin/eslint . --max-warnings 0

# Check formatting without editing files.
fmt-check:
    node_modules/.bin/prettier --check '*.mjs' '*.json' '{src,tests}/**/*.ts'

# Apply source and Nix formatting.
fmt:
    node_modules/.bin/prettier --write '*.mjs' '*.json' '{src,tests}/**/*.ts'
    nixfmt flake.nix nix/*.nix

# Check the resolved TypeScript dependency graph.
architecture:
    node_modules/.bin/depcruise --config .dependency-cruiser.mjs .

# Run local tests with Bun.
test:
    bun test --path-ignore-patterns='**/host/**' tests
    bun test --concurrent --max-concurrency=2 tests/host

# Measure untraced subprocess costs on synthetic requests.
bench-scanners:
    bun --no-install tests/scanners/benchmark.ts

# Compare stable CLI engines with the persistent helper in the evaluation shell.
bench-integrations:
    bun --no-install tests/scanners/integrations.ts

# Compare regex engines and compilation modes on varied developer inputs.
bench-engines:
    bun --no-install tests/scanners/engines.ts

# Compare full replies with validated ranges and measure pending queue memory.
bench-runtime:
    bun --no-install tests/scanners/runtime.ts

# Measure the complete outgoing hooks, including verification after redaction.
bench-requests:
    bun --no-install tests/scanners/requests.ts

# Measure tool hook screening latency, bytes and budgets.
bench-tools:
    bun --no-install tests/scanners/tools.ts

# Check the shipped documentation and project skills.
docs:
    rumdl check README.md AGENTS.md CONTRIBUTING.md docs/adr .agents/skills .github/copilot-instructions.md

# Check event filters, action inputs and workflow expressions.
workflows:
    actionlint
    lefthook validate

# Verify formatting of the development shell.
nix:
    nixfmt --check flake.nix nix/*.nix
    nix flake check --no-build --all-systems

# Build the Nix package, check reproducibility and closure, and verify OpenCode loads it.
verify-nix:
    #!/usr/bin/env bash
    set -euo pipefail
    pkg=$(nix build --no-link --print-out-paths .#gategoblin)
    nix build --rebuild --no-link .#gategoblin.scannerHelper
    nix build --rebuild --no-link .#gategoblin
    closure=$(nix path-info -r "$pkg")
    if printf '%s\n' "$closure" | grep -Eq '/nix/store/[^/]+-(nodejs|pnpm|typescript|scanner-helper|bun|opencode|go-)'; then
      printf 'Unexpected development or runtime dependency in Nix package closure:\n%s\n' "$closure" >&2
      exit 1
    fi
    GATEGOBLIN_NIX_PACKAGE="$pkg" bun --no-install tests/host/nix-package.ts

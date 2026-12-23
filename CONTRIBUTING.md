# Contributing to GateGoblin

## Plan work

Use a **milestone** for a verifiable outcome that groups several issues.
For example, "Prove model-boundary coverage" is complete when the selected
OpenCode versions pass the agreed integration matrix. Close a milestone
with links to that evidence. Keep unscheduled ideas in the backlog.

Use an **issue** for one deliverable with acceptance criteria. For example,
"Verify a split marker in a streamed tool result" should name the expected
output and a benign control. Assign the milestone it advances. Use a type
(`bug`, `feature` or `maintenance`) and the relevant area (`protection`,
`review`, `integration` or `tooling`). Use `research` for an experiment,
`decision` for an architectural question and `needs-decision` or `blocked`
when progress depends on a named prerequisite. Flag `security` and
`breaking-change` where relevant. Use synthetic examples in reports.

Use a [decision record](docs/adr/README.md) to explain a consequential
trade-off. Discuss options first. Get maintainer agreement before marking a
proposal accepted. Link the implementing issue and the check that confirms
the decision. A milestone tracks delivery, not acceptance of a proposal.

## Make and verify a change

1. Start a focused branch from `main`. Read the relevant decisions and
   [engineering rules](.agents/skills/gategoblin-engineering/SKILL.md).
2. Enter `nix develop`. Run `just setup` once per checkout to install locked
   dependencies and Lefthook. After a `pnpm-lock.yaml` change, run
   `just install` and refresh `pnpmDeps.hash` in [nix/package.nix](nix/package.nix)
   (set it to `lib.fakeHash`, run `nix build .#gategoblin` and copy the
   reported `got:` hash).
3. Run `just check` (and `just verify-nix` after packaging or Nix changes)
   before pushing. CI runs `just install check` and `just verify-nix` with full
   Git history. Run `just` to list individual checks.
4. Use [Conventional Commits](https://www.conventionalcommits.org/). Give
   the pull request a conventional title too, since a squash uses it as the
   commit subject. Link the issue, summarize the behavior and show evidence.
5. Merge a passing pull request by rebase or squash. Preserve breaking
   change markers in the resulting commit. Close the issue when its acceptance
   criteria are met.

Before a commit, Lefthook runs `just scan-staged` on additions in the Git
index. Before a push, it runs `just typecheck lint architecture test`. Keep Nix
on Git's `PATH` so hooks can enter the pinned shell. `just scan` checks text
patches and commit messages reachable from `HEAD`, including merges. A later
deletion does not clear an earlier finding. Both scans use Betterleaks 2.0.3
with redacted reports and provider validation and analysis disabled.

Run `bun test tests/screening-corpus.test.ts` in the development shell to
validate the [screening corpus](tests/screening-corpus.ts) for [#3](https://github.com/nb-99/gategoblin/issues/3).
The test checks labels and expected outputs against known synthetic values
without running a scanner or plugin. When evaluating a scanner, normalize its
replacement to `[REDACTED]` before calling `matchesExpected`. The comparison
requires exact text for deliveries and no delivery for withheld actions.

Run `nix develop -c bun test tests/scanners` to reproduce the [offline comparison](tests/scanners/comparison.test.ts)
for [#7](https://github.com/nb-99/gategoblin/issues/7). The comparison joins
fragments before scanning. On macOS ARM64, both pinned CLIs found all ten
marker occurrences with no false positives. The harness scores each occurrence
by rule and line range and checks the reported columns separately.

| Outcome                                 | Betterleaks 2.0.3 | Gitleaks 8.30.1 |
| --------------------------------------- | ----------------: | --------------: |
| Benign inputs preserved exactly         |               4/4 |             4/4 |
| Exact redacted text                     |               6/6 |     Unsupported |
| Flagged actions withheld by the harness |               2/2 |             2/2 |
| Findings with shifted columns           |              0/10 |            3/10 |

Betterleaks `redact --whole` returns replacement text. Gitleaks `--redact`
masks its findings report. The harness never reconstructs text from offsets.
Both detectors use exit 23 for findings and require a matching JSON report.
A missing executable, timeout, unexpected exit or malformed report fails the
comparison.

The harness starts each scanner in a temporary directory with a replacement
environment. The test supplies workspace rules that suppress both findings
in a direct scan of the mixed prompt. Replaying the comparison from that
workspace must reproduce the original results.

The comparison disables Betterleaks validation and analysis. The loopback
proxy observed no connections from either scanner on macOS. Direct connections
remain unverified there. On Linux the test also requires `strace` to observe
`connect`, `sendto`, `sendmsg` and `sendmmsg` on the scanner and its children.
Separate HTTP and HTTPS probes check that the observers work.

Run `nix develop -c just bench-scanners` on an idle host for [#10](https://github.com/nb-99/gategoblin/issues/10).
For Linux x86-64, run the **Checks** workflow manually with `benchmark` enabled.
The [benchmark](tests/scanners/benchmark.ts) reports budget misses without
making host speed a CI requirement. A wrong version, incorrect result or
missing memory measurement stops the run.

| Input size       | Maximum p95 | Minimum throughput | Maximum child peak RSS |
| ---------------- | ----------: | -----------------: | ---------------------: |
| 1 KiB and 64 KiB |       50 ms |         20 scans/s |                128 MiB |
| 1 MiB            |      250 ms |            4 MiB/s |                128 MiB |

We set these per-scan targets before measuring. Each row uses three warmups
and 50 measured subprocesses. Rounds alternate order. Both detectors scan
the same repeated text with either a placeholder or a synthetic marker on
the last line. Each detector must report the expected rule and line for the
marker and no findings for the clean input. Betterleaks also runs a separate
whole-text redaction pass that must return the exact expected text.

Timings include process startup, input and output collection. They exclude
tracing and result checks. Throughput uses total measured time per row.
The report gives the median, nearest-rank p95 and largest child peak resident
set size (RSS). `--version` estimates launch cost. Empty and one-byte scans
measure fixed costs with the scan flags. `extra_ms` is the median difference
from the same round's one-byte scan. It includes data transfer and can be
negative under noise.

On macOS, Bun reports peak RSS for each timed child. On Linux the child can
inherit Bun's memory footprint before the scanner starts. A separate pass
runs each workload 50 more times under GNU time, checks the results again
and uses the highest scanner RSS. These runs do not contribute to latency
or throughput.

Run `nix develop .#evaluation -c just bench-integrations` for the [persistent helper](https://github.com/nb-99/gategoblin/issues/31)
and [stable CLI](https://github.com/nb-99/gategoblin/issues/32) comparison.
On Linux x86-64, enable `integrations` in **Checks**. The evaluation shell
builds the helper against Betterleaks 2.0.3 using upstream's Go module lock.
The release CLI uses Go 1.27.5. The helper uses Nix's Go 1.27.4. Both disable
cgo and strip debug symbols. Compare the first and warm marked 1 KiB rows
to isolate reuse within the same binary.
Both integrations run the corpus with RE2 and Go's standard regex engine,
two workers each.

`first` times a new helper through its first 1 KiB response with a marker.
`warm` reuses one helper per engine for all workloads. Both include framing
and pipe transfers. The startup target is 500 ms p95 with no throughput
minimum. Warm scans target 5 ms p95 for 1 and 64 KiB and 25 ms for 1 MiB.
The throughput and memory limits above still apply to warm scans. Startup
also has the 128 MiB memory limit. These targets are not runtime timeouts.

The harness alternates `cli` and `warm` order each round.
The last two columns compare each helper p95 with the matching CLI p95
in milliseconds saved and speedup. Warm rows share the session's peak RSS.
On Linux the memory pass replays the full session in a fresh helper.

Run `nix develop .#evaluation -c just bench-engines` for [#36](https://github.com/nb-99/gategoblin/issues/36).
On Linux x86-64, run **Checks** with `engines` enabled. The comparison runs
stdlib and RE2 with lazy compilation and with upstream `WithPrecompile()`.
It checks the corpus and [eight additional patterns](tests/scanners/patterns.ts)
before timing. Each variant must produce the exact expected text on every scan.

- `ready` measures launch through a marked and a clean 1 KiB probe.
- `first-use` measures the next 1 KiB configuration sample on each fresh
  helper. It introduces keywords absent from the readiness probes. Apply the
  routine latency target here, and score sustained throughput only for `warm`.
- `warm` reuses one helper per variant. Each round covers clean and marked
  prose, source, dependency metadata, JSON logs and configuration. These
  synthetic inputs repeat snippets at fixed sizes to compare keyword density.
  They do not estimate the frequency of these workloads in a live session.

Rotate the starting variant each round. Run three warmups and 50 measured
rounds serially. Report the maximum process RSS across the fresh helpers
through first use and a separate session peak across all warm workloads.
Linux measures RSS in a separate replay with GNU time.

### Check the local scanner

Run `nix develop -c bun test tests/scanner-` to exercise the
[adapter](src/adapters/scanner/service.ts). Pass the absolute path to the
matching `gategoblin-scanner` binary from the deployment. Create one scanner
per plugin instance and call `close()` on unload. The default shell builds
the helper with lazy RE2. [A small bridge](helper/spans.go) exposes the final
byte ranges from the pinned upstream redactor, including literal repeats.
On upgrades, the [Go tests](helper/main_test.go) compare the rendered ranges
with `Redactor.String`. An empty range list means unchanged only after the
client validates the complete reply.

The FIFO admits up to 32 requests and 32 MiB of UTF-8 input, including the
active scan. Each frame allows 8 MiB of input. Betterleaks may examine up to
65,536 matches, including repeats, before merging them into findings. A scan or
readiness attempt has 5 seconds. The default caller deadline is 15 seconds
including queueing, recovery and one possible retry. A failed decision has
no deliverable text.

For [fixture trust](docs/adr/0012-disclosure.md), the deployment binds the
instance's canonical checkout root and workspace to a stable repository ID
in settings outside the checkout. If the binding is missing or ambiguous,
omit `trust`. Never infer identity from Git remotes or checkout files.
Pass the bound ID as `trust.repository` and a map from IDs to sets of exact,
independently verified nonfunctional strings as `trust.verified`. Remove an
entry to revoke it, including for pending scans. Close the instance before
changing its repository binding. A match covers one entire reported range.

Run `nix develop .#evaluation -c just bench-runtime` to compare full text
and range replies. The `runtime` workflow input also runs this on Linux.
Each protocol row starts a fresh Bun client and helper. After three warmups,
it checks 50 replies and reports median and p95 latency and client peak RSS.
The service rows measure startup through a first clean result and warm scans
of prose and JSON logs through the queue.
The burst probe holds 32 fragmented 1 MiB inputs across one forced replacement.
It reports client heap and RSS growth and live chunk arrays after collection.
Compare ASCII with one non-Latin-1 character per request. Bun can use two
bytes per character for the entire string, so the UTF-8 budget bounds the
wire payload rather than the heap.

### Inspect scan timing

Pass `createDiagnostics()` as the scanner's `diagnostics` sink. Its `summary()`
counts completed scans taking at most 5 ms and the subset delayed at least
25 ms by one earlier request. The default keeps 1,024 records in memory.

In the sink's `snapshot()`, `fieldsScanned` counts nonempty fields whose
checks the helper confirmed for that request. A single nonempty delivery
counts as one regardless of its chunk count. The JSON serialization and the
direct concatenation of multiple blocks each count as a field. Retrying a
field or rechecking fields together adds nothing. [Model batches](docs/adr/0018-model-batches.md)
count only standalone checks confirmed in a complete reply. Reused checks
add nothing. If `fieldsScanned` is zero, check `attempts` and `scanMs`:
an interrupted batch can consume scan time without confirming any fields.
A `field-limit` rejection records zero attempts and zero fields, even when
the hook stops building the snapshot before scanner submission.

Both memory and SQLite summaries report `totalFieldsScanned`, `maxFieldsScanned`,
`fieldCountSamples` and `fieldLimitRejections`. The sample count includes
zeros but excludes older SQLite records without a measurement. The records
contain no field names or values. The installed plugin keeps its sink private
to the server instance.

To opt in, pass `createSqliteHistoryStore({ enabled: true, trustedRoot,
checkoutRoot, path })` as the sink's `history`. Supply a distinct database
path per instance under a private, deployment-owned directory outside the
checkout. Use absolute paths. Call `await history.summary()` for the retained
window and `await history.close()` on unload. The worker prunes on open,
write, summary and while idle. It keeps at most 90 days or 1,000,000 records. Check
`history.lastNotice()` for dropped measurements. Clearing the option stops
writes. The deployment owns removal of an inactive database.

To debug temporarily, pass `enabled: true`, an `expiresAtMs` timestamp and
the scanner's content-screening function to `createDebugSession`. Display
only `screened` results. Call `stop()` to end the session early.

### Check permissions and the host baseline

Run `bun test tests/permissions` to score the [permission cases](tests/permissions/cases.ts)
for [#4](https://github.com/nb-99/gategoblin/issues/4) and the deterministic
[risk and authorization table](src/review/decision.ts) for
[#9](https://github.com/nb-99/gategoblin/issues/9). The synthetic static
policy asks for every shell command except one explicit denial. Of six cases
eligible for one approval, static permissions prompt for all six. The previous
reviewer prompts for two: a bounded commit and a scoped production rollback.
With fixed assessments, the table approves all six eligible cases once. All
three policies preserve the native denial and leave the other nine mandatory
cases pending.

The replay measures policy with [fixed synthetic judgments](tests/permissions/previous-inputs.ts),
not model accuracy. It records the permission hook's final decision after
any changes to the request or instructions. It never runs the example
commands or calls a model. To verify the recording, set `REVIEWER_CHECKOUT`
to a trusted checkout of the pinned previous reviewer with its locked
dependencies installed. Run this command from the development shell:

```sh
bun --no-install tests/permissions/replay.ts "$REVIEWER_CHECKOUT" | diff - tests/permissions/previous.json
```

Run `nix develop -c bun test tests/host` to check the [OpenCode baseline](tests/host/baseline.test.ts)
for [#6](https://github.com/nb-99/gategoblin/issues/6). The development shell
pins OpenCode 2.6.7. The test starts a private server in a temporary project
and allows it to read `sample.txt`. A loopback provider checks the prompt
and tool result. A second server reads both from stored history. A separate
test disconnects the provider and checks that delivery fails.

`just test`, the pre-push hook and CI run this baseline and the
[installed-plugin test](tests/host/installed.test.ts) for [#15](https://github.com/nb-99/gategoblin/issues/15).
Both require a host without system-wide OpenCode configuration or managed
preferences because the host loads them even with a temporary home.

`just pack <new-directory>` stages compiled ESM and the development shell's
scanner in a host-specific test tarball. The test installs it offline without
development dependencies. It checks `session.prompt` redaction at the provider
and in history after restart, provider request counts, helper reuse and cleanup
across reload and shutdown, and blocked admission without the helper.

The flake also exports `packages.<system>.default` (alias `gategoblin`) via
[nix/package.nix](nix/package.nix) with compiled ESM and the paired
`bin/gategoblin-scanner` binary and no runtime Node or development-tool
dependencies. Run `nix develop -c just verify-nix` to build the package, check
bit-for-bit reproducibility of both `gategoblin` and its `scannerHelper` binary
with `nix build --rebuild`, assert a clean runtime closure via `nix path-info`,
and verify that OpenCode loads the built `/nix/store` path directly (both plain
path and `file://` URI) and screens a benign control and a synthetic marker.
Portable public npm distribution remains deferred under
[#20](https://github.com/nb-99/gategoblin/issues/20).

### Prompt admission

On OpenCode 2.6.7, the [installed test](tests/host/installed.test.ts) for
[#16](https://github.com/nb-99/gategoblin/issues/16) and
[#69](https://github.com/nb-99/gategoblin/issues/69) checks `session.prompt`
at the inbox, the loopback provider and in history after restart. GateGoblin
screens the prompt, attachment names, descriptions, mention text, inline
`text/*`, omitted-MIME, structured text (`application/json`, `*+json`,
`application/xml`, `*+xml`, `application/yaml`, `application/x-yaml`,
`application/toml`, `application/javascript`) and UTF-8
`application/octet-stream` (within the 8 MiB text budget) `data:` URLs, URI
strings, URI sources, agent names, skill IDs and plain-JSON prompt metadata.
GateGoblin validates all fields before queuing one request. The scanner checks
each field separately to preserve its detection context and the original
fields together to detect repeats. If a file contains ANSI styling (`ESC [`
followed by digits or semicolons and `m`, including optional `ESC [ K`), the
scanner also checks the fields together with each unstyled body in its original
position. The two views never join to each other. All checks run in one
queue turn and share the five-second attempt limit.
GateGoblin blocks the submission if a finding crosses a field boundary,
the combined scan fails to reproduce any individual finding exactly, or a
finding appears in a non-editable identifier, URI or metadata field.

GateGoblin preserves files it verifies as clean. It keeps the edited original
if only the original needs redaction or both edits agree after removing styling.
If only the unstyled copy needs redaction, it sends that edited copy.
If the edits disagree, it replaces the affected file body with `[REDACTED]`.

For identical fields such as the prompt, GateGoblin keeps the edit that
covers additional repeats. Conflicting edits replace that field with
`[REDACTED]`. Only values flagged in one view need an extra search in the
other. Exact searches share a limit of 134,217,728 UTF-16 code units per
prompt, counting the text length for each search. If the searches would
exceed the limit, GateGoblin first rules out impossible matches in one pass.
If a repeat remains or the searches still exceed the limit, GateGoblin uses
the verified plain copy when only the formatting is affected. Otherwise it
replaces just that file body with `[REDACTED]`.

Each extra body counts toward the byte limit before GateGoblin decodes the
next file. All admission fields share 15 seconds, 1,024 fields and an 8 MiB
text limit, including one newline byte between decoded fields for the combined
scan.

Per [MADR 0022](docs/adr/0022-scannable-content.md), GateGoblin does not
duplicate OpenCode's MIME sniffer or disallow URI schemes. Non-text `data:`
attachments, binary payloads and non-`data:` URIs (`file:`, `media:`, `https:`,
etc.) pass through prompt admission untouched (while URI strings themselves are
still screened). Materialized contents of deferred references (`@file`, `@dir`,
`/skill`, text `media:`) and any disguised text sent to a model provider are
screened by [outgoing model request screening](#outgoing-model-requests).
Materialized reference contents and staged media enter local session history
before outgoing request screening, and secrets inside pixels, PDFs or binary
media can reach the provider unchecked. The hook still rejects non-plain
metadata and flagged identifiers, URIs or metadata. A failed check on scannable
text blocks the entire submission.

Treat other host versions, later plugin edits, synthetic messages and slash
commands other than `/skill` attachments as unsupported. In an earlier probe
before outbound screening, `/goal` sent a synthetic marker to the provider and
stored it unchanged.

### Tool execution and results

On OpenCode 2.6.7, GateGoblin screens both direct and Code Mode local tool calls
with JSON arguments at `execute.before` and `execute.after` (Code Mode hook
behavior is verified in unit tests; installed-host tests exercise direct tool
calls). List GateGoblin last in `plugins`. Leave
OpenCode's built-in [input repair](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/tool-input-repair.ts)
enabled. GateGoblin checks the tool name and [JSON arguments](docs/adr/0017-tool-input.md)
that reach `execute.before`, including decoded keys and strings. OpenCode can
echo an unknown name in an error without calling `execute.after`. GateGoblin
blocks flagged or unverifiable calls and never substitutes redacted arguments.
Supply plain JSON data. Accessors, proxies and custom array iterators can
hide values from the scanner, so GateGoblin refuses them.

OpenCode can remove undeclared fields before the hook and [decode arguments](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/runtime.ts#L88-L97)
after it. GateGoblin cannot see secrets created by a later decoder. OpenCode
can also store the original call, even when execution was blocked. Check
[outgoing model requests](#outgoing-model-requests) separately.

Malformed or incomplete tool arguments can bypass both hooks. OpenCode's
[parser error](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/runner/publish-stream-event.ts#L667-L676)
can include up to 2,048 characters of raw input. The installed test confirms
that a synthetic marker in malformed JSON reaches the client and stored
history. The outgoing HTTP check redacts the plain marker. GateGoblin
screens incomplete arguments and parser excerpts as supplied. If Betterleaks
misses an assignment with escaped quotes or Unicode escapes, the provider
can receive it unchanged.

In protected deployments, deny the `edit` permission for paths where `write`
or `edit` would ask for approval. Both tools can include existing file text
in a [diff preview](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/file-write.ts#L68-L80)
before `execute.after`. In a separate installed probe, `permission.asked`
metadata exposed a synthetic marker to the client for both tools, even though
the user rejected the calls. An `edit` deny rule prevented both previews.

Use plugins that finish all argument edits before their hooks return. An
earlier plugin can still change a nested value through a retained reference
while GateGoblin scans. Listing GateGoblin last cannot prevent that change.

Disable tools that use [`context.tool.call`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool.ts#L387-L408)
if nested redacted results must never feed later calls.
OpenCode 2.6.7 does not identify nested calls in the hooks. In a separate
probe, a parent tool received `[REDACTED]` or a withholding notice as a
successful `read` result. A copy tool could write that text to a file.
Code Mode executes nested tool calls through the same mechanism and can also
publish live progress before `execute.after`. GateGoblin cannot enforce nested
call isolation from the hooks.

Disable other plugins whose tool hooks can throw or reject with unscreened
text. If an earlier `execute.before` hook rejects, OpenCode skips the remaining
hooks and `execute.after`. Even with GateGoblin last, the error can reach the
client and history. GateGoblin cannot enforce this restriction.

The [installed test](tests/host/tools.test.ts) for [#17](https://github.com/nb-99/gategoblin/issues/17)
captures calls to a loopback service with synthetic authentication. It checks
the client event stream, history after restart and the next HTTP model request
separately. It also replays a minimized fast-check failure locally using the
seed and path from the screened report. Run it with
`nix develop --offline -c bun test tests/host/tools.test.ts`.

GateGoblin checks text blocks individually, joined directly and joined with
newlines. A split marker can become one redacted block. For `file` blocks,
GateGoblin screens names, non-`data:` URIs and inline scannable-text `data:`
bodies, while passing non-text media (`image/*`, `application/pdf`, binary
payloads) and empty content arrays through untouched. Unknown non-protocol
content block types, inconsistent findings on scannable text and failed scans
produce a withholding notice. GateGoblin checks metadata and
structured output in the same batch to catch repeated values, keeping those
fields only when the whole batch is clean and dropping oversized or non-plain
metadata/output instead of withholding already-screened text. Terminal results
use a checked copy of enumerable string keys, including those on dictionaries
with no prototype. GateGoblin neither returns nor scans symbol keys or
non-enumerable properties. If only a private property identifies a visible
value as a credential, that value can pass through unrecognized.
Use plain arrays with only indexed entries and `length`. Extra properties on
metadata or output cause GateGoblin to drop those fields.

For errors, GateGoblin checks the message and metadata together and returns
only the screened message. If error metadata exceeds the screening budget,
GateGoblin drops the metadata and still screens the error message.
For native permission denials and corrections, OpenCode 2.6.7 uses private
[error classes](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/to-session-error.ts#L90-L91)
to identify `permission.rejected`. GateGoblin preserves that classification
on a fresh error without copying the original feedback, rules or resources.
Recheck denial and correction handling on host upgrades.

Each tool hook allows 15 seconds, 1,024 fields and 8 MiB including newline
separators. A default `grep` across 100 files with five distinct matches per
line needs over 700 fields for paths, lines, matched strings and metadata.
The installed test checks all 100 lines with and without a synthetic secret.
Denser searches can still exceed the limit. Narrow the pattern or file scope.
Multiple blocks count individually and again as one concatenated field. JSON
counts the indented serialization and each distinct nonempty key and string value.
The name and serialization leave 1,022 fields for decoded argument strings.
GateGoblin limits each JSON snapshot to 65,536 values, including containers.
It restores line breaks in the scanner's copy of the serialization. Otherwise
a multiline configuration file can turn into one long line and time out.

OpenCode publishes
[progress](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/runner/publish-stream-event.ts#L602-L610)
before the result hook and can include it in failed calls. Live progress,
provider-hosted tools, durable calls and later hook edits are outside these
hooks.

#### Measure tool screening

Run `nix develop -c just bench-tools` or select `tools` in the manual Checks
workflow. Each [benchmark](tests/scanners/tools.ts) case starts a fresh Bun
client and production helper, exercises `execute.before` or `execute.after`
through `registerToolScreening` and measures `first_use_ms` on the first call
after readiness before running three warmups and 50 timed trials. Workloads
cover routine `control` payloads, 2 MiB multiline `yaml` (with `metadata` on
`execute.after`), 10,000 repeated JSON `rows` and `multiblock` results with
`output` and `metadata` (clean, marked, split across blocks and contextual
repeats). Every call checks the exact expected result and fails on timeouts or
retries (`attempts !== 1`).

During warmups and timed trials, a 1 ms timer submits a concurrent short probe
to the same scanner. `queue_p95_ms` and `queue_max_ms` report the probe's
`ScanTiming.queueMs` waiting behind the tool call. `scanned_B` reports the mean
helper input bytes per trial, excluding the short probe. `Bun_peak_MiB` covers
the client, and on Linux `helper_peak_MiB` reads the live helper's peak RSS
from `/proc` after the last trial (reported as `-` / `n/a` on macOS).

To score a local run against the
[platform-aware warm p95 budgets](tests/scanners/tool-baseline.ts) and recorded
host baselines, run these commands inside `nix develop`:

```sh
results=$(mktemp)
TOOL_REVISION=$(git rev-parse HEAD) TOOL_RESULTS="$results" just bench-tools
bun --no-install tests/scanners/tool-report.ts "$results"
rm "$results"
```

Warm p95 budgets use `helperP95Ms.routine` (5 ms) for `control` cases, fixed
10 ms (macOS) and 15 ms (Linux) budgets for `multiblock` jitter headroom and
roughly 2× host p95 for heavy `yaml` and `rows` workloads, confirmed against
recorded baselines from `e574ad0` on
[Linux x86-64](https://github.com/nb-99/gategoblin/actions/runs/51137055175)
(AMD EPYC 9V45) and macOS ARM64 (Apple M4 Pro), both with Bun 1.4.5 and
Betterleaks 2.0.3. Heavy 2 MiB dense YAML and 10,000-row JSON workloads exceed
[MADR 0014](docs/adr/0014-lazy-re2.md)'s 25 ms target for 1 MiB inputs because
dense configuration triggers slow Betterleaks patterns
([#41](https://github.com/nb-99/gategoblin/issues/41)) and `execute.before yaml`
amplifies the 2 MiB payload roughly 4× across the serialized snapshot, decoded
string field and combined scan (~8 MiB scanned).

Required [tests](tests/scanners/tools.test.ts) run two untimed verification
calls per case (first use and warm) with the real helper to check exact
results, zero retries, scanned byte ceilings and first-use separation without
gating PRs on host speed. The [report script](tests/scanners/tool-report.ts)
scores each case independently against its platform warm p95 budget, flags
baseline latency regressions above 15% median or 20% p95/queue p95 (with a
0.5 ms floor to ignore sub-millisecond jitter) and reports budget misses
separately from data or correctness errors. On a feature branch, the manual
`tools` workflow runs the same workloads against `main` on the same Linux
runner, writes the Markdown summary and uploads both JSON Lines artifacts
(90 days).

### Outgoing model requests

Run `nix develop --offline -c bun test tests/host/requests.test.ts` to check
[#18](https://github.com/nb-99/gategoblin/issues/18) on OpenCode 2.6.7. The
[installed tests](tests/host/requests.test.ts) capture primary text requests
on two independent loopback routes:

- OpenAI-compatible Chat Completions over HTTP, including a retry after 429.
- OpenAI Responses over WebSocket, including a full replay after the provider
  rejects a continuation. A continuation can reference provider-held state
  without transmitting the previous answer again.

List GateGoblin after all other `http.request` and `experimental.ws.send`
hooks. GateGoblin checks the final JSON body or frame on each attempt. It
leaves transport credentials in headers. A split reply stays intact in the
client stream and history after restart. The provider gets the redacted text
on replay. If the helper fails twice, the affected payload never arrives.
A fresh request in the same session can succeed after recovery.

Use UTF-8 JSON as serialized by `JSON.stringify`. The exact wire and embedded
JSON strings supply [structured context](docs/adr/0019-request-context.md).
The scanner also checks decoded keys and values, including nested objects,
arrays and string literals. [Betterleaks owns detection](docs/adr/0021-detection.md).
GateGoblin preserves the supplied layout. An assignment that Betterleaks
would recognize only after reformatting can pass through unchanged.
GateGoblin decodes JSON escapes only in complete JSON values. It screens
paths, logs and source code as supplied. It does not reassemble secrets
split across records inside embedded documents.

Only the provider's `messages` or `input` list defines a conversation.
GateGoblin joins text blocks within a message, tool output or reasoning
summary. It checks consecutive assistant replies with and without reasoning
summaries. User messages and tool calls end the run. A single match spanning
assistant blocks gets a replacement in each affected block.

GateGoblin withholds requests with duplicate or flagged object keys, ambiguous
edits or flagged protocol identifiers such as model names, function names,
roles, message IDs and tool call IDs. Values in tool schema `examples` are
ordinary data, even under keys such as `id`. If later turns keep replaying
a blocked value from history, start a new session with a clean prompt.
If the scanner flags `prompt_cache_key`, the
plugin drops that optional field so unrelated sessions do not share the
same replacement key. Before rescanning, GateGoblin checks the serialized
payload for exact copies of the original untrusted matches. It withholds the
request if the payload length in UTF-16 code units times the number of
distinct matches exceeds 33,554,432. All checks share the original 15 seconds.

Each check allows 4,096 fields, 65,536 JSON values and 8 MiB across all
views. The 512-field limit for a single tool blocked the follow-up after
120 reads in the installed test. Model requests use a larger batch so the
scanner can still find repeated values across the entire history. A history
over budget can block every later turn. Start a new session in that case.

Each plugin instance [holds up to 32 requests](docs/adr/0020-request-preparation.md)
sharing 128 MiB of raw HTTP and WebSocket input (up to 32 MiB per request,
updated for media payloads in [MADR 0022](docs/adr/0022-scannable-content.md)),
including incomplete reads.
It screens one complete model request at a time, in order of readiness,
through any redaction and verification. A small model request can wait
behind a large one. Other scans can enter the scanner
between requests. The scanner's separate 8 MiB text limit counts the serialized
request (excluding skipped base64 media payloads) once alongside all decoded
text views. The plugin
sends the joined text and field lengths in one frame. Install the plugin and
helper together. A helper with the old protocol fails readiness.

The helper checks each field separately and requires every finding to recur
at the same byte range in the joined scan. When verifying an edit, the same
helper can skip a standalone check once for identical text with no findings.
A trusted fixture still counts as a finding. GateGoblin rebuilds the views,
checks the rewritten wire and repeats the complete joined scan. A replacement
helper or a new provider attempt starts with full checks.

Treat other providers, URLs, headers, later edits and unverified
[auxiliary calls](#auxiliary-model-calls) as outside these hooks. Non-text
base64 media payloads (`image/*`, `audio/*`, `video/*`, `application/pdf`) pass
through [unscreened](docs/adr/0022-scannable-content.md) and do not count
against the 8 MiB text scan budget, so large images and PDFs remain usable
across multi-turn sessions.

In a separate installed probe, a refused WebSocket handshake led to one HTTP
`/v1/responses` request that sent the redacted marker and benign control.
Other fallback paths remain unverified.

On OpenCode 2.6.7, the installed test also runs a second plugin that injects a
reminder through `experimental.step` with either plugin order. The reminder
bypasses prompt admission and remains in local history. Both transports redact
the marker before delivery, including on retry.

#### Measure outgoing screening

Run `nix develop -c just bench-requests` or select `requests` in the manual
Checks workflow. Each [benchmark](tests/scanners/requests.ts) case starts
a fresh Bun client and production helper. Readiness and three warmups precede
50 timed trials. A marked trial changes a user instruction and keeps the
large result or history intact. Each delivery must match the expected bytes.
Compare `full` with `marked` to isolate reuse. Both redact the same input,
but `full` repeats every standalone check during verification.
On a branch, the workflow runs the same workloads against `main` on the
same runner. On `main`, manually or each Monday, it compares against the
[recorded measurements](tests/scanners/request-baseline.ts) from `75ba6c3`
on [Linux x86-64](https://github.com/nb-99/gategoblin/actions/runs/50543195421)
(AMD EPYC 9V45) and macOS ARM64 (Apple M4 Pro). Both used Bun 1.4.5 and
Betterleaks 2.0.3. The scheduled job runs on Linux.

To compare a clean checkout with the recorded results locally, run these
commands inside `nix develop` on either recorded platform:

```sh
results=$(mktemp)
REQUEST_REVISION=$(git rev-parse HEAD) REQUEST_RESULTS="$results" just bench-requests
bun --no-install tests/scanners/request-report.ts "$results"
rm "$results"
```

Latency covers the whole trial, including reading the replacement HTTP body.
The burst starts five requests together. Wire bytes describe one request.
The last warmup counts reserved UTF-8 bytes (fields and separators) and
standalone bytes saved for one trial, including verification. Timed trials
must admit the same number of requests. Helper exchanges and input bytes are
averages per trial. Byte counts exclude frame headers and field lengths.
`Bun_peak_MiB` covers the client. On Linux, `helper_peak_MiB` reports the
live helper's peak RSS from `/proc` after the last trial. A dash means the
measurement was unavailable.
Retries, refusals and short scans delayed at least 25 ms behind one request
are totals. A 1 ms timer submits the short scan. `timer_lag_p95_ms` measures
how late the timer ran. `short_wall_p95_ms` measures the entire wait from
trial start to the short scan's result, including that first millisecond.
Scanner queue time excludes preparation and timer delay.

The limit probe varies ASCII bytes, complete JSON rows or complete reads.
It reports the largest clean request delivered in that series. For a burst,
all five must arrive. Compare refusal counts alongside burst latency.
The [#52](https://github.com/nb-99/gategoblin/issues/52) reference at
`2cb8a95` delivered four of five 3,072-row results per trial.

#### Check outgoing regressions

Required [tests](tests/scanners/requests.test.ts) run one untimed trial per
case with the real helper. They check exact deliveries, the recorded size
floors and byte ceilings, zero retries and one exchange per clean request
or two per edit. They also check how many standalone bytes the helper skips
during verification. The clean repeated JSON budget is under twice the wire
size. The [large file tests](tests/scanner-runtime.test.ts) allow three
times the wire size per pass for a 2.52 MiB file with distinct rows. They
also check delivery of five concurrent 2 MiB files on each transport.

Read the outgoing job summary before downloading the JSON Lines artifact
(90 days). Investigate any refusal, retry or budget violation. Recheck a
median increase over 15% or a rise over 20% in p95, short-scan wall p95 or
peak RSS on the same runner. Host speed and memory never gate a PR. Each
file starts with the revision, host and sampling details. To compare runs,
match rows by `route`, `shape` and `mode`. Update a baseline only with a
reviewed explanation and new measurements on both hosts.

Keep the stretch goals separate from regression thresholds. Aim for 2–3×
lower clean JSON p95 and 2× lower marked JSON and history p95 relative to
`2cb8a95`. The table shows that reference in milliseconds, clean / marked.
Aim for client burst peaks of at most 270 MiB for HTTP and 220 MiB for
WebSocket. Linux reached 339.7 and 222.8 MiB. Keep the helper below 80 MiB.
It peaked at 38.5 MiB on Linux and 62.4 MiB on macOS in clean and marked trials.

| Workload  |    Linux HTTP | Linux WebSocket |    macOS HTTP | macOS WebSocket |
| --------- | ------------: | --------------: | ------------: | --------------: |
| JSON      | 42.20 / 77.98 |   28.49 / 71.15 | 21.01 / 44.23 |   17.77 / 40.54 |
| 810 reads | 12.80 / 26.96 |    9.46 / 24.54 |  7.00 / 13.18 |    6.00 / 10.98 |

### Auxiliary model calls

Do not send unscreened content through `ctx.experimental.generate.text`.
On OpenCode 2.6.7, this stateless call skipped the session
`generate`, `model.request` and `http.request` hooks. The loopback provider
received the synthetic marker unchanged. Plugins that use this API need
their own screening before transmission. This includes any future
[permission reviewer](https://github.com/nb-99/gategoblin/issues/19).

Run `nix develop --offline -c bun test tests/host/auxiliary.test.ts` for
[#21](https://github.com/nb-99/gategoblin/issues/21). The
[installed test](tests/host/auxiliary.test.ts) verifies these paths on
OpenCode 2.6.7:

- Automatic titles, manual compaction and `session.generate` ran their
  respective `title`, `compaction` and `generate` hooks, then `model.request`
  and `http.request`. All three used HTTP, even with WebSocket selected for
  OpenAI Responses. The provider received benign text with the markers redacted.
- The first turn after compaction reused the stored summary and an
  `experimental.step` reminder. The provider received both with their markers
  redacted.
- A nested session created with `parentID` ran two levels below the root.
  Its request and the parent turn that reused its reply carried redacted
  text. These turns and the post-compaction turn used HTTP for Chat
  Completions and WebSocket for Responses.

The original summary and nested reply remained in local history. These
checks do not establish coverage for background compaction, the `subagent`
tool itself, stateless modalities such as transcription, or reviewer calls.

## Prepare a release

Use a commit SHA for an unreleased snapshot. For a versioned preview, use
pre-1.0 SemVer. The first release is `0.1.0`. After that, fixes bump patch,
features and breaking changes bump minor while below `1.0.0`. A pre-1.0
version is still a regular release. Use a suffix such as `1.0.0-rc.1` only
for a deliberate release candidate with a separate prerelease configuration.

1. When ready, run the **Release** workflow on `main` with `prepare`.
   Release Please proposes a version and changelog from conventional commits.
   This requires GitHub Actions permission to create pull requests.
2. Review the release diff. If GitHub requests approval to run CI on the
   bot's pull request, approve the checks. Merge only after they pass.
3. Run **Release** on `main` with `publish` to tag the merged release and
   create a GitHub release. This workflow never publishes to npm.

To leave the experimental series, agree on the compatibility contract and
verify the [host matrix](docs/adr/0010-opencode-tests.md). Include the footer
`Release-As: 1.0.0` in a commit that reaches `main`. Verify the proposed
version before merging the release pull request.

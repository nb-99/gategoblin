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
2. Run `nix develop` and then `just` to list the available checks. Run
   `just check` before pushing. CI uses the same recipes. During bootstrap
   these check Markdown, workflow syntax, Nix formatting and flake evaluation.
3. Use [Conventional Commits](https://www.conventionalcommits.org/). Give
   the pull request a conventional title too, since a squash uses it as the
   commit subject. Link the issue, summarize the behavior and show evidence.
4. Merge a passing pull request by rebase or squash. Preserve breaking
   change markers in the resulting commit. Close the issue when its acceptance
   criteria are met.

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

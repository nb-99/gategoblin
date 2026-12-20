# GateGoblin pull request reviews

Before raising a finding, check the [decision index](../docs/adr/README.md)
and the relevant records. Follow the [ADR check](../.agents/skills/gategoblin-adr-check/SKILL.md).
Apply accepted decisions. Proposals are open questions, and superseded
records provide history. Cite the governing ADR when a comment depends on scope.

## Who owns the behavior?

- GateGoblin screens content at verified OpenCode boundaries (0011).
  Check prompts, supported attachments, tool inputs, results, errors and
  outgoing model requests, including retries. Ordinary assistant replies
  stream and enter local history unchanged. Screen them on reuse.
- OpenCode owns tool argument repair, validation and execution (0017).
  Check what reaches the hook. Do not require proof that clean arguments
  stay identical through host processing.
- [Betterleaks owns detection](../docs/adr/0021-detection.md). GateGoblin
  supplies the original content, supported decoded forms and protocol text
  joins. Logs, source code and embedded documents are data, not conversations.
- Protection is mandatory. Permission review is optional and off by default
  (0002). The deployment owns isolation and credential delivery (0001).

## Assess a reported miss

Trace the supported input from the hook to Betterleaks and then to the
destination. Flag omitted content, incorrect decoding, ignored findings,
unsafe edits, delivery after failed screening and unnecessary refusals of
ordinary work. Apply the failure and fixture policies (0005, 0012, 0016).

If Betterleaks completed the scan of all required inputs and returned no
finding, a match on reformatted JSON alone is not a GateGoblin defect.
Do not request detector keywords, regex rules, alternate layouts or parity
with a historical serialization to recover that match.

Give a concrete example with synthetic data, the expected and observed
outcome, and an ordinary case that must keep working. Distinguish a result
you verified from an inference. Prefer the smallest in-scope correction.

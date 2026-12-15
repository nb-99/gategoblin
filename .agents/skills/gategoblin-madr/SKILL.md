---
name: gategoblin-madr
description: >-
  Use for GateGoblin architecture discussions, drafting or reviewing Markdown
  Architecture Decision Records (MADRs), accepting or superseding decisions,
  and checking whether the implementation confirms a decision.
---

# GateGoblin decisions

1. **Qualify.** Record a choice when it is costly to reverse, surprising
   without context and involves real alternatives. For routine choices use
   an issue or the change description. Read the repository's `docs/adr/`
   index and any relevant records first.
2. **Discuss.** Name the problem, constraints and a concrete scenario. Compare
   viable options, including the current approach. Explain the main cost of
   your recommendation and what evidence would change it. Ask about the
   unresolved trade-off that most affects the outcome.
3. **Propose.** Read [the template](template.md) beside this skill. Update an
   existing proposal for the same question or take the next four-digit number
   in `docs/adr/`. Use `NNNN-short-title.md` and link it from the index. Keep
   one decision per record. Write the recommendation as a proposal and leave
   measurable confirmation criteria. Link any issue collecting evidence.
4. **Decide.** Only mark a record `accepted` after explicit maintainer agreement.
   Record the date, chosen option, rationale and cost. A draft, an experiment
   or merging a proposal is not acceptance. Mark a declined proposal `rejected`
   with the reason. Update the index when status changes.
5. **Confirm.** Implement accepted choices in linked work. Connect each
   guarantee to a test, check or observation. Add links to the evidence and
   identify any unverified assumptions. If a check contradicts the decision,
   bring the result back for discussion.
6. **Revisit.** Preserve accepted rationale. Propose a new numbered record for
   a changed decision. On acceptance, mark the old one `superseded` and link
   both ways. Check numbering, relative links and Markdown before finishing.

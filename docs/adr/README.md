# Architecture decisions

Each [MADR](https://adr.github.io/madr/) records a trade-off and how to
verify it. A proposal invites discussion. Merging a draft does not accept it.
Use the [decision process](../../.agents/skills/gategoblin-madr/SKILL.md)
and [template](../../.agents/skills/gategoblin-madr/template.md).

| Record                              | Status     | Question                                        |
| ----------------------------------- | ---------- | ----------------------------------------------- |
| [0001](0001-scope.md)               | accepted   | Where does GateGoblin's authority end?          |
| [0002](0002-plugin.md)              | accepted   | Should protection and review ship together?     |
| [0003](0003-boundaries.md)          | accepted   | How do we enforce module boundaries?            |
| [0004](0004-toolchain.md)           | accepted   | How do we build and distribute the plugin?      |
| [0005](0005-failures.md)            | accepted   | What happens when screening or review fails?    |
| [0006](0006-screening.md)           | superseded | Where do we screen content?                     |
| [0007](0007-scanner.md)             | accepted   | How do we evaluate runtime screening?           |
| [0008](0008-review.md)              | accepted   | What justifies a one-time approval?             |
| [0009](0009-diagnostics.md)         | accepted   | Which diagnostics may we retain?                |
| [0010](0010-opencode-tests.md)      | accepted   | What proves OpenCode compatibility?             |
| [0011](0011-screening.md)           | accepted   | When do we screen assistant-generated content?  |
| [0012](0012-disclosure.md)          | accepted   | How do we trust fixtures per repository?        |
| [0013](0013-betterleaks.md)         | superseded | Which runtime scanner should we use and how?    |
| [0014](0014-lazy-re2.md)            | accepted   | Which engine should the persistent helper use?  |
| [0015](0015-scan-timing.md)         | accepted   | How do we measure delays behind other scans?    |
| [0016](0016-finding-ranges.md)      | accepted   | How do we preserve exact finding boundaries?    |
| [0017](0017-tool-input.md)          | accepted   | Which tool arguments does GateGoblin screen?    |
| [0018](0018-model-batches.md)       | accepted   | When does a model batch confirm field checks?   |
| [0019](0019-request-context.md)     | accepted   | Which JSON views supply request context?        |
| [0020](0020-request-preparation.md) | accepted   | When can a model request expand into views?     |
| [0021](0021-detection.md)           | accepted   | Who decides what counts as a secret?            |
| [0022](0022-prompt-references.md)   | accepted   | How does admission handle references and media? |

---
name: gategoblin-adr-check
description: >-
  Check all GateGoblin architecture decisions before choosing an implementation,
  planning a feature, fixing a bug, refactoring or acting on review feedback.
---

# Check the decision boundary

1. List `docs/adr/` and read the index. Check the status and decision outcome
   of every numbered record, including records missing from the index.
   Read the relevant records in full, including their confirmation criteria.
2. Identify which component owns the behavior. Apply accepted decisions and
   follow their references to earlier decisions they retain. Treat proposals
   as open questions and superseded records as history.
3. For a reported detection miss, check what reached Betterleaks and what it
   returned. Fix missing supported input or mishandled findings. A completed
   scan with no finding does not justify a second detector.
4. Before editing, name the governing records and the observable check for
   the change. If the change requires a new decision or conflicts with an
   accepted one, use `gategoblin-madr` and settle the trade-off first.

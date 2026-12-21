---
description: Find repeatedly patched areas, diagnose shared structural causes, and propose fixes as before/after diagrams
argument-hint: '[Nd|YYYY-MM-DD..YYYY-MM-DD] [pr-number|branch|path...] [-- focus]'
---

Find where `$ARGUMENTS` keeps getting patched, decide whether those patches share a structural cause, and propose changes that remove the whole class of problem. Read-only until the user picks proposals: never edit code, commit, push, or comment.

## Scope

Parse `$ARGUMENTS`. A time token sets the window, default trailing 7 days; resolve dates with `date`. Everything after a standalone `--` is focus guidance that directs attention but cannot lower the evidence bar.

- No target: the whole repository on its default branch.
- A PR number or branch: the areas that change touches. Resolve a PR with `gh pr view`. Its own commits are evidence, and so is the default-branch history of the same files and their neighbors over the window. A PR is too small to show repetition alone; the question is whether it is another patch on an existing hotspot.
- Paths: only history under them.

If the window holds too little history to show repetition, widen it once to 30 days and say so.

## Evidence

Gather with `git log` and `gh`; delegate bulk history reading when the window is large.

1. Rank areas by corrective change, not raw churn: fixes, reverts, follow-ups to a just-merged change, repeated edits to the same function or config, and files that always change together. Merged PRs, their review threads, and linked issues say why a change was needed when the commit message does not.
2. Drop noise: lockfiles, generated files, formatting, renames, dependency bumps, and areas that are simply under active feature development.
3. A hotspot needs at least three separate corrective changes in the window. Read each diff, not just its subject.

## Diagnosis

For each hotspot, state the one mechanism that made every patch necessary, such as duplicated state, a missing single owner, an invariant enforced by convention, a leaky boundary, or implicit ordering. Verify it against the current code and name the next bug it predicts. If the patches are unrelated, or the cause is local, say so and drop the hotspot. No structural finding is a valid result; do not manufacture one.

## Proposals

At most five, strongest first, each removing a mechanism rather than adding a guard, check, or test around it. Prefer making the bad state unrepresentable, giving one owner, or deleting a path. Reject a proposal that outweighs the problem it removes.

Each proposal carries a title of at most six words, the class of problem it ends in one sentence, the commits or PRs it would have made unnecessary, its blast radius (files, callers, migrations), and its main risk.

## Diagrams

Draw one before and one after SVG per proposal, written by hand, in a fresh `mktemp -d` directory with an `index.html` showing each pair side by side under its title.

- Big picture: at most eight boxes per diagram, labels of at most three words, large type, no paragraphs or legends.
- Same layout and positions in both diagrams so the eye sees only what changed.
- Before: mark in red where the patches landed, with the patch count. After: mark in green what replaces it; removed parts are simply absent.
- Arrows show ownership or data flow, one meaning per diagram.

Render the page in a browser and inspect a screenshot; fix overlapping, clipped, or unreadable text before showing it. Then open the page for the user.

## Decision

Print a table with one row per proposal: title, problem class ended, evidence count, blast radius, risk. List dropped hotspots in one line each with the reason. Then ask the user which proposals to take, as a multi-select with none as a valid answer.

For each accepted proposal, record it through `backlog-source-workflow` when the repository has a backlog source; otherwise print a brief with the goal, constraints, done-criteria, and paths, ready for `/implement`. Do not start implementing unless the user asks.

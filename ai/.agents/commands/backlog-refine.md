---
description: Refine backlog items into dispatch-ready work with executable verification
argument-hint: '[backlog-source|remote-ref] [item selectors] [--promote]'
---

Refine `$ARGUMENTS` so each item can be implemented by one agent and proven correct by another that never saw the implementation. This command writes items only: do not implement, edit source, create worktrees, or acquire claims.

## Scope

Use `backlog-source-workflow` to resolve the source and selectors. Without item selectors, refine open unclaimed items in the ready (`todo`) category; refine `draft`/`backlog`-category items only when named. Skip claimed or in-progress items and report them. Guard every write with the item version and reread after writing.

## Refine Each Item

Read the item's full intent, history, related items, and the code it touches. Preserve product intent and stable IDs; change wording, not goals.

- **Intent:** state the problem, the outcome, and what is out of scope. Record the affected surfaces (`files`, paths) so supervisors can run disjoint items in parallel.
- **Size:** one item fits one worker's context and lands as one change. Split only independently deliverable work, linking the pieces with `blocked_by` where order is real and `parent` only for grouping; keep tightly coupled steps together.
- **Dependencies:** add `blocked_by` for genuine ordering, including cross-repository prerequisites. Remove edges that only reflect preference.
- **Acceptance criteria:** each one names an observable outcome and its verify recipe on one line: the exact command and expected result, or the screen or endpoint, the action, and the expected observation. Write recipes against the project's verification target (the `Verification` section of the repository's instructions; see `backlog-verify`), never against implementation details that may change. A criterion that restates the task, or that only its implementer could judge, is not done.
- **Human steps:** a criterion or delivery step that only a person can perform or check (a credential, a production action, a physical device, an approval) is written up front as a `Human:` entry per `backlog-source-workflow`'s Human Handoff, so it is planned for rather than discovered mid-run.

Resolve open questions from repository and provider evidence first. Ask the user the remaining product or architecture decisions in one batch via `ask_user_question`, with a recommendation for each, and record the answers in the item.

## Dispatch-Ready Bar

An item is dispatch-ready when its intent is unambiguous, every acceptance criterion has a verify recipe, its dependencies are recorded, and no decision is outstanding.

- A ready-category item that misses the bar after refinement is not safe to dispatch: record the exact open question in the item and move it back to the `draft`/`backlog` status so supervisors skip it. Never leave it ready with a note.
- With `--promote`, move named `draft`/`backlog` items that meet the bar to the ready status. Without it, leave their status unchanged and report which would qualify.

## Report

Print a compact table in dependency order: Item, Changes made, Verdict (`ready` / `demoted: <open question>` / `split into <IDs>` / `skipped: <reason>`), and which ready items can run in parallel. List separately the questions still waiting on the user.

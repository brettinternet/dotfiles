---
description: Implement one backlog item completely in an isolated worktree
argument-hint: '<backlog-source|remote-ref> [item selector] [--delivery auto|merge|pr|branch]'
---

Use `backlog-source-workflow` to select one unclaimed item from `$ARGUMENTS`: resumable or review-pending work first, then the earliest dependency-ready item, then a blocked item whose recorded evidence can now resolve it. Acquire a provider-native claim when available, unless a supervisor already holds it (`WORKLEASE_RUN_ID` is set or an orchestrator such as `backlog-supervise` explicitly delegates a pre-claimed session). If nothing is eligible, report the exact claim, dependency, or blocker.

## Worktree Isolation

Always implement in an isolated Git worktree via `worktree-lifecycle`:
- If already running inside a dedicated linked worktree for this item (such as one created by `backlog-supervise` or opened manually for the item), stay in it.
- Otherwise, inspect existing worktrees (`mise exec worktrunk -- wt list --format=json` and `agent-creation.json`) and reuse a verified worktree for the item when resuming, or create one from the item's primary checkout with `mise exec worktrunk -- wt switch --create <branch> --base <base> --no-cd --format=json` (parse JSON from stdout separately from stderr; inspect `.config/wt.toml` before unattended creation and ask if unapproved hooks are unfamiliar). Name `<branch>` `<id-lower>-<short-slug>` (e.g., `bl-42-add-wait`) so `bl` auto-links it.
- Perform all edits, checks, and commits inside `<worktree>` while keeping the shell rooted in the primary checkout so cleanup does not orphan the session's cwd.

## Implementation and Review

Read the selected item's full intent, acceptance criteria, history, and relevant code. Treat the entire item as the unit of completion and follow the `implement` workflow through implementation, validation, and required delivery. Identify every acceptance criterion and delivery obligation before editing, then keep working until each is satisfied with evidence. Checklist entries, implementation milestones, commits, and progress reports are not stopping points. Do not defer reachable item-scoped work to a follow-up or ask whether to continue.

After implementation and focused checks, perform at most one general review pass at a depth proportional to risk. Fix only concrete, item-scoped defects with an identifiable trigger and observable impact, then rerun the affected checks. Do not begin another general review unless a correction materially changed the design or behavior. Do not pursue speculative improvements, unrelated cleanup, or stylistic preferences.

## Delivery and Completion

Before finishing, check the result against the item's full intent, every acceptance criterion, and required delivery obligations. Continue working on any unmet requirement within your authority; ordinary implementation difficulty and failing checks are work to resolve, not blockers. Refresh repository and provider state.

- **Supervised run** (`WORKLEASE_RUN_ID` is set or an orchestrator such as `backlog-supervise` owns integration, completion, and worktree/pane cleanup): stop after clean, verified commits on `<branch>` and recording commits, verification, review outcome, and readiness (or exact blocker) in the authoritative provider, then reread it. When the orchestrator runs its own verification, skip the `verifier` subagent and leave unchecked any Definition of Done entry that requires an independent verifier pass or describes `<base>` after the merge. Do not run `wt merge`, `wt remove`, `git push`, `gh pr create`, mark the item done, or release its claim.
  - Work only in the worktree, and write to the provider only under the session, that the orchestrator names.
  - Nobody is at the pane to approve a prompt, so prefer the repository's test runners and task targets over inline `bun -e` or `python -c` probes, which trigger `dcg-guard`.
  - Record each acceptance criterion and Definition of Done entry from the worktree with `bl ac <ID> check <N> [--dod] --session <S> -- COMMAND`, so `bl` runs the check and stamps the worktree's head. Use plain `--evidence` only when no command can verify the entry, and never `bl -C <primary checkout>`, which stamps that checkout's head instead.
  - Proof commands must leave no files behind: the orchestrator reruns them before landing and refuses a worktree they dirty. Write logs and scratch output outside the worktree.
- **Standalone run:** resolve and execute `--delivery auto|merge|pr|branch` (default `auto`) per `backlog-source-workflow` (invoking `backlog-implement` standalone explicitly authorizes pushing its own feature branch and opening a PR when `pr` mode is selected):
  - Before final provider writes (`bl done`, `bl handoff`, `bl release`, or provider equivalent), renew or re-acquire your claim if the lease may have lapsed during long checks, user prompts, or host sleep.
  - In `merge` mode, rebase before you prove, so the commit that lands is the one the evidence names: commit pending item updates in the primary checkout, rebase `<worktree>` onto `<base>` (`wt step rebase <base>`, resolving any conflict there), record evidence on the rebased tip, then merge it unchanged with `--no-rebase`. If `wt merge` reports `Branch not rebased` or a `pre-merge` failure, fix it in `<worktree>`, commit, and repeat from the rebase.
  - After recording commits, verification, review outcome, and handoff/PR link in the authoritative provider, reread it. Skip worktree removal if this session itself was started inside that linked worktree so its live cwd is not deleted.

Mark the item complete only when its acceptance criteria and required delivery obligations are satisfied. Stop incomplete only for a genuine blocker that cannot be resolved with available tools and authority, or an explicit user instruction to stop. Finish every reachable part first. If only a person can supply what remains: in a supervised run, park the item per `backlog-source-workflow`'s Human Handoff without asking in the pane; standalone, ask for the exact decision or action in the current session and resume after the answer, parking it the same way if it stays unanswered. For any other unresolved blocker, preserve any uncommitted or unmerged worktree for inspection and persist the evidence, exact missing input or external action, objective unblock condition, and next resumable step in the authoritative provider before releasing your claim.

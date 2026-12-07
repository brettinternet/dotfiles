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

- **Supervised run** (`WORKLEASE_RUN_ID` is set or an orchestrator such as `backlog-supervise` owns integration, completion, and worktree/pane cleanup): stop after clean, verified commits on `<branch>` and recording commits, verification, review outcome, and readiness (or exact blocker) in the authoritative provider, then reread it. Do not run `wt merge`, `wt remove`, `git push`, `gh pr create`, mark the item done, or release its claim.
- **Standalone run:** resolve `--delivery auto|merge|pr|branch` (default `auto`, honoring explicit flag or request wording) for the target repository:
  - Under `auto`, choose without prompting when signals are clear (invoking `backlog-implement` standalone explicitly authorizes pushing its own feature branch and opening a PR when `pr` mode is selected): inspect repo instructions (`AGENTS.md`, `CONTRIBUTING.md`, `.config/wt.toml`) and, when a GitHub remote exists, check default-branch rulesets (`gh api repos/{owner}/{repo}/rules/branches/{default}`), classic protection (`gh api repos/{owner}/{repo}/branches/{default}/protection`), and owner type (`gh repo view --json owner,defaultBranchRef`).
    - Select **`pr`** when default-branch rulesets or branch protection are active, when repo instructions specify a PR workflow, or when the repo is organization-owned (`Organization`) without explicit local-merge instructions.
    - Select **`merge`** when the default branch is unprotected and the repo is personal-owned (`User`) or local-only (or repo instructions specify local merges).
    - Ask once via `ask_user_question` only when genuinely ambiguous (such as an offline/failed protection check on a non-personal repo or conflicting repo rules).
  - **`merge` mode:** check primary checkout cleanliness (never discard unrelated user edits; commit tracked `backlog/` updates for this item if needed per repo workflow), run `mise exec worktrunk -- wt merge --branch <branch> --no-squash --format=json` (use squash only if the repo requires squash merges; if `<base>` advanced and there is no `pre-merge` test hook, verify tests pass on the rebased tip first). Only after commits land on `<base>`, record commits, verification, and review outcome in the authoritative provider, mark the item complete, reread it, and confirm the verified worktree is removed (skip removal if this session started inside that linked worktree so its live cwd is not deleted).
  - **`pr` mode:** push `<branch>` (`git -C <worktree> push -u origin <branch>`), open or update the PR (`gh pr create`) referencing the item ID, summary, and verification, record the PR link, verification, and review outcome in the authoritative provider, move to review status if configured, reread it, and release the claim without marking `done` unless repo policy says so. Remove the verified pushed worktree (`mise exec worktrunk -- wt remove <branch> --foreground --format=json`) unless this session started inside it.
  - **`branch` mode:** confirm clean, verified commits on `<branch>`, record commits, verification, review outcome, and next resumable step in the authoritative provider, reread it, release the claim without marking `done`, and retain the branch and worktree.

Mark the item complete only when its acceptance criteria and required delivery obligations are satisfied. Stop incomplete only for a genuine blocker that cannot be resolved with available tools and authority, or an explicit user instruction to stop. Finish every reachable part first. If human input or permission is required, actively ask for the exact decision or action in the current session and resume after the answer; do not merely report the blocker and end. If the blocker remains unresolved, preserve any uncommitted or unmerged worktree for inspection and persist the evidence, exact missing input or external action, objective unblock condition, and next resumable step in the authoritative provider before releasing your claim.

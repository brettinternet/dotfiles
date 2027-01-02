---
name: backlog-source-workflow
description: Resolve and operate on bl, Markdown, GitHub Issues, Linear, and other provider-backed work.
---

# Backlog Source Workflow

Keep the selected provider authoritative. The calling command supplies intent and mutation authority.

Resolve explicit sources first. Without one, use repository configuration or ask only when several sources are equally plausible. Match items by stable ID before exact title; do not fuzzy-match ambiguity away.

Use the provider's supported interface: use the `bl` skill when the repository has a `backlog.yaml` or `backlog.local.yaml` (including GitHub, Linear, or other sources configured there), preserve loose Markdown structure, use `gh` for GitHub Issues, and an authenticated first-party integration for other providers.

Read enough collection state to understand status, dependencies, active claims, and prior progress. Prerequisites precede dependents. Prefer resumable work in the earliest ready wave. Treat ordinary implementation difficulty and failing tests as work, not blockers.

For `bl` sources, let `bl next --claim --start` select and claim as the `bl` skill describes. Otherwise, when repository instructions name a Worklease queue view for the source, let it select and claim instead of choosing yourself: `worklease queue next --view NAME --claim --start --session ID --json` (MCP `queue_next` with `claim` and `start`), adding `--item SOURCE:ITEM` for an explicitly requested item. The returned claim is the lock; any `transition.outcome` other than `applied` means status unchanged, not a lost claim. If it reports no ready work, fall back to your own selection only for review-pending or blocked items whose evidence can now resolve them, and claim that item with `worklease acquire` on the exact `resources` reported by `worklease queue query --view NAME --json`.

Otherwise use provider-native claims or concurrency controls when available. When `WORKLEASE_RUN_ID` is set, follow the `worklease` skill's supervised-run rules (do not acquire, heartbeat, or release, and write `$WORKLEASE_RUN_RESULT` before exiting). Refresh before consequential writes, record useful progress in the provider, and reread after writing. Never create a writable local shadow for remote work.

When a command works a PR without claiming its item (PR follow-up, review), record a linked PR phase only for PRs it acted on: for `bl` sources, record a handoff as the `bl` skill describes. Other sources record nothing.

When refining an item, preserve product intent and stable IDs. Record a bounded next action, observable acceptance with a verify recipe per criterion (preferably one command that exits 0 only when the criterion holds, so its result can be recorded by running it; otherwise the steps and expected observation), affected surfaces, and genuine dependencies. Split only independently deliverable work; keep tightly coupled steps together.

When unblocking, investigate repository and provider evidence before asking the user. Preserve a blocker only for a real decision, external action, unavailable capability, or unresolved dependency. Record the answer or objective unblock condition where the next agent will find it.

When you find work outside the item you are on (a defect seen in passing, a verifier's observation, a follow-up), create it in the source's `draft`/`backlog` status, never the ready status, and say what you saw and where (`bl new '<title>' --status draft`). Only the user promotes it, for example with `backlog-refine --promote`, so an unattended run never takes up work it generated.

## Human Handoff

When all that remains on an item needs a person (a credential, an account or console action, an approval, a physical or production check, or a product decision), park it instead of blocking the run:

1. Finish, verify, and commit every reachable part first, including prep that shortens the human step (scripts, config, drafts, exact commands).
2. Write each human step as an unchecked checklist entry prefixed `Human:` that is executable as written: where, the exact command or click path and values, and the observable result that proves it worked. For a decision, list the options and your recommendation; the answer goes in the entry's evidence. Use `bl ac ID add 'Human: ...' --dod` (a task-list entry for other providers) and label the item `needs-human`.
3. Record a handoff: what is done, the evidence, any retained branch or worktree, and the pickup, meaning exactly what the person runs after the steps (`bl done ID` when nothing else remains, otherwise the command that resumes the agent work).
4. Release the claim (the supervisor does this in a supervised run), leave the status unchanged, and continue with independent work.

A parked item (`needs-human` with unchecked `Human:` entries) is neither abandoned nor resumable: skip it and report its pickup. Once every `Human:` entry is checked, remove the label and resume it ahead of new work.

## Delivery Modes

When a command supports `--delivery auto|merge|pr|branch` (default `auto`), resolve delivery per target repository before integrating:

- Honor explicit `--delivery merge|pr|branch` (or explicit request wording).
- Under `auto`, choose without prompting when signals are clear: inspect repo instructions (`AGENTS.md`, `CONTRIBUTING.md`, `.config/wt.toml`) and, when a GitHub remote exists, check default-branch rulesets (`gh api repos/{owner}/{repo}/rules/branches/{default}`), classic protection (`gh api repos/{owner}/{repo}/branches/{default}/protection`), and owner type (`gh repo view --json owner,defaultBranchRef`).
  - Select **`pr`** when default-branch rulesets or branch protection are active, when repo instructions specify a PR workflow, or when the repo is organization-owned (`Organization`) without explicit local-merge instructions.
  - Select **`merge`** when the default branch is unprotected and the repo is personal-owned (`User`) or local-only (or repo instructions specify local merges).
  - Ask once via `ask_user_question` only when genuinely ambiguous (such as an offline/failed protection check on a non-personal repo or conflicting repo rules).
- Execute the resolved mode from the surviving primary checkout:
  - **`merge`:** check primary checkout cleanliness (never discard unrelated user edits; commit tracked `backlog/` updates for delivered items if needed per repo workflow), bring the branch up to date first (`mise exec worktrunk -- wt -C <worktree> step rebase <base>`), verify and record evidence on that rebased tip, then run `mise exec worktrunk -- wt merge --branch <branch> --no-squash --no-ff --no-rebase --format=json` (creates a semi-linear `Merge branch '<branch>'` commit so `bl` links landed changes after branch deletion; `--no-rebase` makes the verified commit the one that lands, where a rebase inside `wt merge` would rewrite it after its evidence was recorded, and it refuses with `Branch not rebased` when `<base>` has moved since, in which case rebase and verify again; omit `--no-ff` or use squash only if repo policy requires linear or squashed history). Only after commits land on `<base>`, record verification and mark the item complete, then confirm the verified worktree is removed (`mise exec worktrunk -- wt remove <branch> --foreground --format=json` if still present).
  - **`pr`** (only when authorized by the command's documented flow or explicit user instruction): push `<branch>` (`git -C <worktree> push -u origin <branch>`), open or update the PR (`gh pr create`) referencing the item ID, summary, and verification, record the PR link and handoff in the authoritative provider, move to review status if configured, and release the claim without marking `done` unless repo policy says so. Remove the verified pushed worktree (`mise exec worktrunk -- wt remove <branch> --foreground --format=json`).
  - **`branch`:** confirm clean, verified commits on `<branch>`, record handoff in the authoritative provider, release the claim without marking `done`, and retain the branch and worktree.

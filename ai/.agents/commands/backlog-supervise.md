---
description: Supervise parallel Herdr agents implementing backlog items in worktrees
argument-hint: '[backlog-source|remote-ref]... [item selectors] [--parallel N] [--delivery auto|merge|pr|branch] [--tab-group auto|item|shared] [--kind auto|pi|claude|codex] [--watch]'
---

Orchestrate parallel coding agents in Herdr to work through `$ARGUMENTS`, confining each worker's context to one item in its own Git worktree while you own scheduling, supervision, integration, and cleanup.

## Preflight and Scope

Verify you are inside Herdr (`test "${HERDR_ENV:-}" = 1`). If not, stop and say so; never inspect or control another Herdr session.

Parse `$ARGUMENTS` using `backlog-source-workflow`:
- **Sources and selectors:** accept one or more backlog sources (preserving explicit source priority order), `bl --workspace NAME`, loose Markdown, GitHub Issues, or Linear, plus optional item selectors. When explicit item IDs are supplied, work only those items; respect `blocked_by` edges among them, and stop or ask if a selected item depends on an incomplete item outside the explicit list rather than silently expanding scope. Without item selectors, work through all open eligible items, skipping `draft`/`backlog`-category items unless explicitly named by ID.
- **Options:** `--parallel N` (default `3`), `--delivery auto|merge|pr|branch` (default `auto`), `--tab-group auto|item|shared` (default `auto`), `--kind auto|pi|claude|codex` (default `auto`), `--watch` (keep waiting for newly added or externally unblocked items once the current queue drains).

Before spawning anything, reconcile existing state: check `~/.local/state/backlog-supervise.json` (if present), `agent --list`, `mise exec worktrunk -- wt list --format=json`, and active items/claims (`bl ls 'category:active' --json`, `bl ls 'is:claimed' --json`, or provider equivalent). Adopt any live workers and verified worktrees from an earlier or compacted pass rather than spawning duplicates.

For any open `in-progress` (`category:active`) item in scope that is **not** one of your adopted workers, verify whether another agent or human is actively on it before touching it:
1. Check Worklease claims (`bl show <ID> --json` → open unexpired `data.claims`), live contact channels (`data.sessions[].contact`, such as a live Herdr pane or Claude peer), `agent --list` / `herdr pane list`, and linked changes (`bl changes <ID> --json`).
2. If another session holds an active claim, any session reports a live contact channel (`working`, `idle`, `waiting`), or a live pane is running in its linked worktree, leave it untouched (treat dependents as waiting on external work).
3. If it already has an open PR, report it as review-pending instead of re-implementing it.
4. Otherwise (no active claim, no live contact/pane, no open PR): inspect `bl history <ID> --json` and any linked worktree (`wt list --format=json` and `agent-creation.json`). Resume abandoned prior agent work ahead of new `todo` items (reusing its linked worktree when present, or creating a fresh one if absent). If ownership is ambiguous (dirty unowned worktree, human edits, or uncoordinated activity), report it and ask via `ask_user_question` before claiming or resuming.

## Delivery Mode

Resolve delivery per target repository before dispatching workers and announce the chosen mode:
- Honor explicit `--delivery merge|pr|branch` (or explicit request wording).
- Under `--delivery auto`, choose automatically without prompting when signals are clear (invoking `backlog-supervise` explicitly authorizes pushing each worker's feature branch and opening its PR when `pr` mode is selected):
  - Inspect repo instructions (`AGENTS.md`, `CONTRIBUTING.md`, `.config/wt.toml`) and, when a GitHub remote exists, check default-branch rulesets (`gh api repos/{owner}/{repo}/rules/branches/{default}`), classic protection (`gh api repos/{owner}/{repo}/branches/{default}/protection`), and owner type (`gh repo view --json owner,defaultBranchRef`).
  - Select **`pr`** when default-branch rulesets or branch protection are active, when repo instructions specify a PR workflow, or when the repo is organization-owned (`Organization`) without explicit local-merge instructions.
  - Select **`merge`** when the default branch is unprotected and the repo is personal-owned (`User`) or local-only (or repo instructions specify local merges).
  - Ask once via `ask_user_question` only when genuinely ambiguous (such as an offline/failed protection check on a non-personal repo or conflicting repo rules).

**Split of ownership:** you own worktree creation (`agent-creation.json` receipts), per-worker claims and background lease keepalives, serialized delivery, `bl done` in `merge` mode, worktree removal from the surviving primary checkout, and pane closure. Workers stay jailed to their worktree and stop after clean, verified commits and a handoff.

## Dispatch and Layout

Read the full dependency graph (`bl next -n 0 --json` for `bl` sources, adding `--explain` when per-item exclusion reasons are needed; provider graph otherwise) and dynamically fill up to `--parallel N` slots as workers finish—do not wait for full wave barriers. Use `data.summary` (`readyUnclaimed`, `activeClaims`, `blockedByInFlight`, `blockedExternally`) to distinguish in-flight work from settled/blocked states, and under `--workspace NAME` read `data.projects[].root` to locate each local repo's primary checkout. Prefer ready unclaimed items that unblock downstream work and touch disjoint file areas (`files`, paths, labels) relative to active workers.

For each item to dispatch:
1. **Create worktree:** from the item's primary repo checkout (`worktree-lifecycle`), inspect `.config/wt.toml` before unattended creation (never run `wt config approvals add --all -y` on unreviewed hooks; ask via `ask_user_question` if project hooks are unapproved and unfamiliar). Run `mise exec worktrunk -- wt switch --create <branch> --base <base> --no-cd --format=json` and parse JSON from stdout separately from stderr (`wt` emits `◎` hook progress lines on stderr). Name `<branch>` `<id-lower>-<short-slug>` (e.g. `bl-42-add-wait`) so `bl changes`, `.`, and `bl handoff` auto-link it.
2. **Claim under a distinct worker session:** mint a unique staging session ID per worker (e.g. `sup-<run>-<id-lower>`). Never reuse one session across concurrent `bl` items (`bl next --claim` resumes a held claim first). Acquire and start before launch (`bl claim <ID> --session <S_stage> --json` then `bl start <ID> --session <S_stage> --json`, or provider/Worklease equivalent).
3. **Place in your Herdr workspace:** always omit `-w` so tabs stay in `$HERDR_WORKSPACE_ID`:
   - `--tab-group auto`: if another active worker in the same repo shares the item's `parent` epic or `milestone` and that group tab has fewer than 2 panes, pass `-t <group-label> --reuse-tab`; otherwise give it its own tab `-t <id-lower>`.
   - `--tab-group item`: always `-t <id-lower>`.
   - `--tab-group shared`: `-t supervise --reuse-tab`.
4. **Launch matching agent, bind session, and attach lease keepalive:**
   - Start the worker in `<worktree>` with `agent <id-lower> -k <kind> -t <tab> [--reuse-tab] -T "<ID>: <short title>" -C <worktree>` (omit `-e BL_SESSION` when transferring so the pane does not keep a stale staging env var).
   - If the `agent start` JSON reports a real harness session ID in `.result.agent.agent_session` (`value` when `kind == "id"`, or the UUID after `_` in the `.jsonl` stem for Pi `kind == "path"`), transfer the claim via `bl transfer <ID> --session <S_stage> --to-session <S_real> --to-agent <kind> --json` so the claim unifies with `bl handoff`, `bl history`, and `bl resume`, and set `S_w = S_real`. Otherwise keep `S_w = S_stage` (or launch directly with `-e BL_SESSION=<S_stage> -e WORKLEASE_SESSION_ID=<S_stage> -p '<prompt>'`).
   - For `bl` repos with coordination enabled, immediately start a detached OS-level lease keepalive bound to the worker pane's lifetime so leases never expire while you are blocked on `ask_user_question` or while a worker pauses for approval (and still exit immediately when the pane closes or crashes):
     `AGENT_POLL_INTERVAL=5 nohup bl -C <repo> heartbeat --session <S_w> -- agent --wait-any <live-name> --until absent </dev/null >/dev/null 2>&1 &`
   - Submit the prompt via `herdr agent prompt <live-name> '<prompt>' --wait --until working --until blocked` (or `agent ... -p '<prompt>'`, which auto-adapts `/skill:` for Pi/Claude/Codex; if calling `herdr agent prompt` directly, use `/skill:backlog-implement` for Pi, `/backlog-implement` for Claude, and `$backlog-implement` for Codex).
   - The prompt must invoke `backlog-implement <source> <ID>` and state the supervised boundary: the item is already claimed under `--session <S_w>` in `<worktree>` on `<branch>`; stay inside `<worktree>`; prefer repo test runners (`bun test`, `pytest`, `go test`, etc.) over inline `bun -e`/`python -c` subshell probes that trigger `dcg-guard`; verify every acceptance criterion with `--evidence`, run focused checks and one review pass, commit clean changes on `<branch>`, and record a `bl handoff` (using `--session <S_w>`) or provider progress note with commits, verification, and readiness or exact blocker; do **not** run `wt merge`, `wt remove`, `git push`, `gh pr create`, `herdr pane close`, `bl done`, or `bl release`—stop cleanly so the supervisor integrates and cleans up.
5. **Persist worker state:** record `{item, source, repo, branch, worktree, live_name, pane_id, tab, session, started_at, last_activity_at, nudges}` in `~/.local/state/backlog-supervise.json`.

## Supervision Loop

While any worker is active:
1. **Wait across all active workers without busy-polling:**
   - **When `herdr_watch` is available (Pi):** call `herdr_watch({ action: "start", names: [<all-active-live-names...>], label: "<repo>" })` (keeping default `ignoreFocused: true`). If it returns `watching: false`, handle `matched` immediately; otherwise end the turn and let Herdr socket events wake you with the full `matched` and `agents` snapshot (while displaying live worker status in the widget).
   - **Else when `until` is available:** exclude any worker currently `focused: true` and `idle`/`blocked` from `<unfocused-live-names...>` (re-checking focused workers via `agent --list` on each wakeup) and call `until({ action: "start", condition: "agent --wait-any <unfocused-live-names...> --timeout 0s --exit-on-timeout", intervalSeconds: 3, timeoutSeconds: 1800, label: "watch workers" })`. End the turn; `pi-until` delivers the matching JSON stdout directly in the wake receipt.
   - **Otherwise (Claude Code / Codex):** renew leases via batched `bl heartbeat --session <S_1> --session <S_2> ... --json` as a backup check and run `agent --wait-any <unfocused-live-names...> --timeout 4m`, excluding currently-focused `idle`/`blocked` panes.
2. **Handle every matched worker:**
   - **User focused (`focused: true`):** the user took over the pane; do not send prompts/keys or close it until unfocused and settled.
   - **`blocked`:** inspect the **full** prompt and command via `herdr agent read <name> --source recent-unwrapped --lines 120` and `--source visible`.
     - **Factual question** clearly answered by the item spec or codebase → answer via `herdr agent prompt <name> "..."`.
     - **Low-risk `dcg-guard` prompt** (non-critical `heredoc.*` or `dcg:analysis_incomplete` confirmation) → assess the **full** visible command:
       - **Auto-approve** (`herdr agent send-keys <name> enter` after verifying `Yes` is highlighted) only when the entire command is visible and clearly read-only, localhost-only, or strictly confined to the worker's worktree or OS temp dir—with no secrets, no external network writes, no `rm`, no outside-worktree mutations, and no destructive/protected Git ops.
       - **Auto-deny** (`herdr agent send-keys <name> down enter` after verifying `No` is next, then nudge via `herdr agent prompt <name>`) if it reaches outside the worktree, runs `git push` / `wt merge` / `wt remove`, or is truncated past scrollback (tell the worker to run repo test files/runners instead of a giant inline script).
     - **Escalate via `ask_user_question` + notification** (`herdr notification show` and `noon-notify` when configured) for destructive `core.git:*` ops, outside-worktree directory access grants, `bl auth`/`bl trust`, credentials/secrets, external writes, product/architecture decisions, or any command whose safety is not 100% clear. Name the worker's tab, live name, and exact prompt so the user can answer here (for you to relay) or jump to the pane.
   - **`done` / `idle` / `absent`:** never treat Herdr status as proof of completion. Verify durable state: read the pane tail (if present), inspect git in `<worktree>` (clean tree, commits ahead of `<base>`), and reread the provider (`bl show <ID> --json`, `bl history <ID> --json` for AC evidence and handoff/blocker). If a worker's lease ever lapsed (e.g. after host sleep), re-claim under its same `<S_w>` (`bl claim <ID> --session <S_w> --json`) before delivery.
     - **Ready to deliver:** run serialized delivery below, remove from active ledger, and immediately refill slots.
     - **Genuine blocker recorded:** release the claim if still held, preserve any uncommitted/unmerged worktree for inspection (or close the unfocused pane only if clean), record the blocker, and keep independent items moving.
     - **Incomplete stop or recoverable error:** nudge via `herdr agent prompt <name>` naming the exact unmet AC, dirty diff, or failure (at most 2 nudges). After 2 failed nudges, release the claim, preserve the worktree/pane for inspection, mark escalated, and continue independent items.
   - **`unknown` or idle >25m** (no git, provider, or output progress): inspect output, nudge once if recoverable, else escalate without discarding changes.

## Serialized Delivery and Cleanup

Deliver ready workers **one at a time per repository** from the surviving primary checkout:

- **`merge` mode:**
  1. Check primary checkout cleanliness. Native `bl` writes update `backlog/` in the primary checkout; never discard unrelated user edits. If `backlog/` is Git-tracked and modified by the supervised items, commit only those item paths per repo workflow (e.g. `docs(backlog): ...`) so the primary tree stays clean for merge.
  2. Run `mise exec worktrunk -- wt merge --branch <branch> --no-squash --format=json` (use squash only if the repo requires squash merges). If `<base>` advanced since branch creation and the repo has no `wt` `pre-merge` test hook, verify tests pass on the rebased tip before fast-forwarding `<base>`.
  3. If `wt merge` stops on a rebase conflict or `pre-merge` failure, it leaves the state open in `<worktree>`: prompt the still-open worker pane to resolve, re-verify, and commit (up to 2 tries), then retry `wt merge --branch <branch>`.
  4. Only **after** the commits land on `<base>`, mark the item done (`bl done <ID> --session <S_w> --if-version <V> --json` or provider equivalent) so `blocked_by` dependents immediately branch from merged code.
  5. Confirm the worktree is removed (`mise exec worktrunk -- wt remove <branch> --foreground --format=json` if still present) and close the unfocused pane (`agent --close <live-name>`).

- **`pr` mode (authorized by this command's documented flow):**
  1. Push `<branch>` (`git -C <worktree> push -u origin <branch>`) and open or update the PR (`gh pr create`) referencing the item ID, summary, and verification.
  2. Record the PR link/handoff in the provider, move to review status if configured, and release the claim (`bl release <ID> --session <S_w> --json`). Do **not** mark `done` before the PR merges unless repo policy says so; leave `blocked_by` dependents gated rather than branching off unmerged code unless the user requests stacked PRs.
  3. Remove the verified pushed worktree (`mise exec worktrunk -- wt remove <branch> --foreground --format=json`) and close the unfocused pane (`agent --close <live-name>`).

- **`branch` mode:**
  1. Confirm clean committed `<branch>`, record handoff, release the claim without marking `done`, close the unfocused pane, and retain the branch/worktree.

## Finish

When 0 workers are active for a `bl` source:
- Without `--watch`: run `bl next -n 0 --wait --exit-when-settled --timeout 5m --json` when external `activeClaims > 0` may unblock remaining items; once `reason` is `empty` or `all-blocked` (or no eligible targeted items remain), finish.
- With `--watch`: wait for newly added or externally unblocked items via `bl next -n 0 --wait --timeout 15m --json` and dispatch as they appear until interrupted.

Stop when all targeted or open eligible items are delivered, blocked on genuine external/human blockers, or escalated (and no workers remain, unless `--watch` is active). Prune completed entries from `~/.local/state/backlog-supervise.json` and print a compact summary table: Item, Source, Delivery (landed commit / PR URL / branch), Outcome (`done` / `pr-open` / `blocked` / `escalated`), and any retained worktrees or panes with reasons.

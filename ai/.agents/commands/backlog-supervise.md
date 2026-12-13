---
description: Supervise parallel Herdr agents implementing backlog items in worktrees
argument-hint: '[backlog-source|remote-ref]... [item selectors] [--parallel N] [--delivery auto|merge|pr|branch] [--tab-group auto|item|shared] [--kind auto|pi|claude|codex] [--wait|--watch]'
---

Orchestrate parallel coding agents in Herdr to work through `$ARGUMENTS`, confining each worker's context to one item in its own Git worktree while you own scheduling, supervision, integration, and cleanup.

## Preflight and Scope

Verify you are inside Herdr (`test "${HERDR_ENV:-}" = 1`). If not, stop and say so; never inspect or control another Herdr session.

Parse `$ARGUMENTS` using `backlog-source-workflow`:
- **Sources and selectors:** accept one or more backlog sources (preserving explicit source priority order), `bl --workspace NAME`, loose Markdown, GitHub Issues, or Linear, plus optional item selectors. When explicit item IDs are supplied, work only those items; respect `blocked_by` edges among them, and stop or ask if a selected item depends on an incomplete item outside the explicit list rather than silently expanding scope. Without item selectors, work through all open eligible items, skipping `draft`/`backlog`-category items unless explicitly named by ID.
- **Options:** `--parallel N` (default `3`), `--delivery auto|merge|pr|branch` (default `auto`), `--tab-group auto|item|shared` (default `auto`), `--kind auto|pi|claude|codex` (default `auto`), `--wait` (if nothing is ready on startup, wait without busy-polling until ready work appears, drain that wave, then exit—pairs with `/loop` for fresh sessions between waves with zero idle LLM turns), `--watch` (continuously wait for newly added or externally unblocked items both on startup and after each wave drains until interrupted; takes precedence over `--wait`).

Before spawning anything, resolve each target repository's primary checkout (from `data.projects[].root` under `bl --workspace NAME` or each explicit source's root) and reconcile existing state across all target repos: check `~/.local/state/backlog-supervise.json` (if present), `agent --list`, `mise exec worktrunk -- wt list --format=json` in each `<repo>`, and active items/claims (`bl -C <repo> ls 'category:active' --json`, `bl -C <repo> ls 'is:claimed' --json`, or `--workspace NAME` / provider equivalent). Scope every per-item `bl` (`bl -C <repo> ...`) and `wt` command below to that item's resolved `<repo>` primary checkout. Adopt any live workers and verified worktrees from an earlier or compacted pass rather than spawning duplicates.

For any open `in-progress` (`category:active`) item in scope that is **not** one of your adopted workers, verify whether another agent or human is actively on it before touching it:
1. Check Worklease claims (`bl -C <repo> show <ID> --json` → open unexpired `data.claims`), live contact channels (`data.sessions[].contact`, such as a live Herdr pane or Claude peer), `agent --list` / `herdr pane list`, and linked changes (`bl -C <repo> changes <ID> --json`).
2. If another session holds an active claim, any session reports a live contact channel (`working`, `idle`, `waiting`), or a live pane is running in its linked worktree, leave it untouched (treat dependents as waiting on external work).
3. If it already has an open PR, report it as review-pending instead of re-implementing it.
4. Otherwise (no active claim, no live contact/pane, no open PR): inspect `bl -C <repo> history <ID> --json` and any linked worktree (`wt list --format=json` and `agent-creation.json`). Resume abandoned prior agent work ahead of new `todo` items (reusing its linked worktree when present, or creating a fresh one if absent). If ownership is ambiguous (dirty unowned worktree, human edits, or uncoordinated activity), report it and ask via `ask_user_question` before claiming or resuming.

## Delivery Mode

Resolve `--delivery auto|merge|pr|branch` (default `auto`) per target repository before dispatching workers using `backlog-source-workflow` and announce the chosen mode. Invoking `backlog-supervise` explicitly authorizes pushing each worker's feature branch and opening its PR when `pr` mode is selected.

**Split of ownership:** you own worktree creation (`agent-creation.json` receipts), per-worker claims and background lease keepalives, serialized delivery, `bl done` in `merge` mode, worktree removal from the surviving primary checkout, and pane closure. Workers stay jailed to their worktree and stop after clean, verified commits and a handoff.

## Dispatch and Layout

Read the full dependency graph (`bl next -n 0 --json` for `bl` sources, adding `--explain` when per-item exclusion reasons are needed; provider graph otherwise) and dynamically fill up to `--parallel N` slots as workers finish—do not wait for full wave barriers. Use `data.summary` (`readyUnclaimed`, `activeClaims`, `blockedByInFlight`, `blockedExternally`) to distinguish in-flight work from settled/blocked states, and under `--workspace NAME` read `data.projects[].root` to locate each local repo's primary checkout. Prefer ready unclaimed items that unblock downstream work and touch disjoint file areas (`files`, paths, labels) relative to active workers. If 0 workers are active and 0 eligible items are ready immediately (including on startup), jump straight to **Waiting for Work and Finish**.

For each item to dispatch:
1. **Create worktree:** from the item's primary repo checkout (`worktree-lifecycle`), inspect `.config/wt.toml` before unattended creation (never run `wt config approvals add --all -y` on unreviewed hooks; ask via `ask_user_question` if project hooks are unapproved and unfamiliar). Run `mise exec worktrunk -- wt switch --create <branch> --base <base> --no-cd --format=json` and parse JSON from stdout separately from stderr (`wt` emits `◎` hook progress lines on stderr). Name `<branch>` `<id-lower>-<short-slug>` (e.g. `bl-42-add-wait`) so `bl changes`, `.`, and `bl handoff` auto-link it.
2. **Claim under a distinct worker session:** mint a unique staging session ID per worker (e.g. `sup-<run>-<id-lower>`). Never reuse one session across concurrent `bl` items (`bl next --claim` resumes a held claim first). Acquire and start before launch (`bl -C <repo> claim <ID> --session <S_stage> --json` then `bl -C <repo> start <ID> --session <S_stage> --json`, or provider/Worklease equivalent).
3. **Place in your Herdr workspace:** always omit `-w` so tabs stay in `$HERDR_WORKSPACE_ID`:
   - `--tab-group auto`: if another active worker in the same repo shares the item's `parent` epic or `milestone` and that group tab has fewer than 2 panes, pass `-t <group-label> --reuse-tab`; otherwise give it its own tab `-t <id-lower>`.
   - `--tab-group item`: always `-t <id-lower>`.
   - `--tab-group shared`: `-t supervise --reuse-tab`.
4. **Launch matching agent, bind session, and attach lease keepalive:**
   - Start the worker in `<worktree>` with `agent <id-lower> -k <kind> -t <tab> [--reuse-tab] -T "<ID>: <short title>" -C <worktree>` (omit `-e BL_SESSION` when transferring so the pane does not keep a stale staging env var).
   - If the `agent start` JSON reports a real harness session ID in `.result.agent.agent_session` (`value` when `kind == "id"`, or the UUID after `_` in the `.jsonl` stem for Pi `kind == "path"`), transfer the claim via `bl -C <repo> transfer <ID> --session <S_stage> --to-session <S_real> --to-agent <kind> --json` so the claim unifies with `bl handoff`, `bl history`, and `bl resume`, and set `S_w = S_real`. Otherwise keep `S_w = S_stage` (or launch directly with `-e BL_SESSION=<S_stage> -e WORKLEASE_SESSION_ID=<S_stage> -p '<prompt>'`).
   - For `bl` repos with coordination enabled, immediately start a detached OS-level lease keepalive bound to the worker pane's lifetime so leases never expire while you are blocked on `ask_user_question` or while a worker pauses for approval (and still exit immediately when the pane closes or crashes):
     `AGENT_POLL_INTERVAL=5 nohup bl -C <repo> heartbeat --session <S_w> -- agent --wait-any <live-name> --until absent </dev/null >/dev/null 2>&1 &`
   - Submit the prompt via `herdr agent prompt <live-name> '<prompt>' --wait --until working --until blocked` (or `agent ... -p '<prompt>'`, which auto-adapts `/skill:` for Pi/Claude/Codex; if calling `herdr agent prompt` directly, use `/skill:backlog-implement` for Pi, `/backlog-implement` for Claude, and `$backlog-implement` for Codex).
   - The prompt must invoke `backlog-implement <source> <ID>` and state the supervised boundary: the item is already claimed under `--session <S_w>` in `<worktree>` on `<branch>`; stay inside `<worktree>`; prefer repo test runners (`bun test`, `pytest`, `go test`, etc.) over inline `bun -e`/`python -c` subshell probes that trigger `dcg-guard`; verify every acceptance criterion with `--evidence`, run focused checks and one review pass, commit clean changes on `<branch>`, and record a `bl handoff` (using `--session <S_w>`) or provider progress note with commits, verification, and readiness or exact blocker; do **not** run `wt merge`, `wt remove`, `git push`, `gh pr create`, `herdr pane close`, `bl done`, or `bl release`—stop cleanly so the supervisor integrates and cleans up. When the item has completed `blocked_by` prerequisites (especially in another repo), append a brief **Upstream context** block with each prerequisite's ID, repo, landed commit or PR URL, and key `bl -C <upstream-repo> history <UPSTREAM-ID> --json` handoff notes (such as new endpoints, schema/contract changes, env vars, or versions).
5. **Persist worker state:** record `{item, source, repo, branch, worktree, live_name, pane_id, tab, session, started_at, last_activity_at, nudges}` in `~/.local/state/backlog-supervise.json`.

## Supervision Loop

While any worker is active:
1. **Wait across all active workers without busy-polling:**
   - **When `herdr_watch` is available (Pi):** call `herdr_watch({ action: "start", names: [<all-active-live-names...>], label: "<repo-or-workspace>" })` (keeping default `ignoreFocused: true`; use the workspace name or `multi-repo` when >1 repo is active). If it returns `watching: false`, handle `matched` immediately; otherwise end the turn and let Herdr socket events wake you with the full `matched` and `agents` snapshot (while displaying live worker status in the widget).
   - **Else when `until` is available:** exclude any worker currently `focused: true` and `idle`/`blocked` from `<unfocused-live-names...>` (re-checking focused workers via `agent --list` on each wakeup) and call `until({ action: "start", condition: "agent --wait-any <unfocused-live-names...> --timeout 0s --exit-on-timeout", intervalSeconds: 3, timeoutSeconds: 1800, label: "watch workers" })`. End the turn; `pi-until` delivers the matching JSON stdout directly in the wake receipt.
   - **Otherwise (Claude Code / Codex):** renew leases per repo via batched `bl -C <repo> heartbeat --session <S_1> --session <S_2> ... --json` as a backup check and run `agent --wait-any <unfocused-live-names...> --timeout 4m`, excluding currently-focused `idle`/`blocked` panes.
2. **Handle every matched worker:**
   - **User focused (`focused: true`):** the user took over the pane; do not send prompts/keys or close it until unfocused and settled.
   - **`blocked`:** inspect the **full** prompt and command via `herdr agent read <name> --source recent-unwrapped --lines 120` and `--source visible`.
     - **Factual question** clearly answered by the item spec or codebase → answer via `herdr agent prompt <name> "..."`.
     - **Low-risk `dcg-guard` prompt** (non-critical `heredoc.*` or `dcg:analysis_incomplete` confirmation) → assess the **full** visible command:
       - **Auto-approve** (`herdr agent send-keys <name> enter` after verifying `Yes` is highlighted) only when the entire command is visible and clearly read-only, localhost-only, or strictly confined to the worker's worktree or OS temp dir—with no secrets, no external network writes, no `rm`, no outside-worktree mutations, and no destructive/protected Git ops.
       - **Auto-deny** (`herdr agent send-keys <name> down enter` after verifying `No` is next, then nudge via `herdr agent prompt <name>`) if it reaches outside the worktree, runs `git push` / `wt merge` / `wt remove`, or is truncated past scrollback (tell the worker to run repo test files/runners instead of a giant inline script).
     - **Escalate via `ask_user_question` + notification** (`herdr notification show` and `noon-notify` when configured) for destructive `core.git:*` ops, outside-worktree directory access grants, `bl auth`/`bl trust`, credentials/secrets, external writes, product/architecture decisions, or any command whose safety is not 100% clear. Name the worker's tab, live name, and exact prompt so the user can answer here (for you to relay) or jump to the pane.
   - **`done` / `idle` / `absent`:** never treat Herdr status as proof of completion. Verify durable state: read the pane tail (if present), inspect git in `<worktree>` (clean tree, commits ahead of `<base>`), and reread the provider (`bl -C <repo> show <ID> --json`, `bl -C <repo> history <ID> --json` for AC evidence and handoff/blocker). If a worker's lease ever lapsed (e.g. after host sleep), re-claim under its same `<S_w>` (`bl -C <repo> claim <ID> --session <S_w> --json`) before delivery.
     - **Ready to deliver:** run serialized delivery below, remove from active ledger, and immediately refill slots.
     - **Genuine blocker recorded:** release the claim if still held, preserve any uncommitted/unmerged worktree for inspection (or close the unfocused pane only if clean), record the blocker, and keep independent items moving.
     - **Incomplete stop or recoverable error:** nudge via `herdr agent prompt <name>` naming the exact unmet AC, dirty diff, or failure (at most 2 nudges). After 2 failed nudges, release the claim, preserve the worktree/pane for inspection, mark escalated, and continue independent items.
   - **`unknown` or idle >25m** (no git, provider, or output progress): inspect output, nudge once if recoverable, else escalate without discarding changes.

## Serialized Delivery and Cleanup

Deliver ready workers **one at a time per repository** from the surviving primary checkout following `backlog-source-workflow`'s delivery modes, with these supervisor specifics:

- **`merge` mode:**
  - If `wt merge` stops on a rebase conflict or `pre-merge` failure, it leaves the state open in `<worktree>`: prompt the still-open worker pane to resolve, re-verify, and commit (up to 2 tries), then retry `wt merge --branch <branch> --no-squash --no-ff --format=json` (matching the delivery command).
  - Only **after** the commits land on `<base>`, mark the item done (`bl -C <repo> done <ID> --session <S_w> --if-version <V> --json` or provider equivalent) so `blocked_by` dependents immediately branch from merged code.
  - Confirm worktree removal and close the unfocused pane (`agent --close <live-name>`).
- **`pr` mode (authorized by this command's documented flow):**
  - Push, open/update the PR (cross-linking related upstream commits/PR URLs in the PR description and handoff when the item depends on `blocked_by` prerequisites or shares a `parent` epic/`milestone` with delivered items across repos), record the PR link/handoff, and release the claim (`bl -C <repo> release <ID> --session <S_w> --json`) without marking `done` before merge unless repo policy says so; leave `blocked_by` dependents gated rather than branching off unmerged code unless the user requests stacked PRs.
  - Remove the verified pushed worktree and close the unfocused pane (`agent --close <live-name>`).
- **`branch` mode:**
  - Confirm clean committed `<branch>`, record handoff, release the claim without marking `done`, close the unfocused pane, and retain the branch/worktree.

## Waiting for Work and Finish

When 0 workers are active and 0 eligible items are ready (on startup or after draining a wave):

- **Build a side-effect-free readiness check for `until` (Pi):** preserve resolved source flags (`-C <repo>`, `--workspace NAME`, query), combine multiple sources with `||`, and use `intervalSeconds: 30` for local `bl`/Markdown or `60`–`120` for remote providers (GitHub/Linear):
  - `bl` ready check: `bl next -n 0 --json | jq -e '.ok and (.data.items | length > 0)' >/dev/null` (when explicit item IDs were supplied, filter `.data.items` to those targeted IDs so unrelated items do not false-wake).
  - `bl` ready-or-settled check (for default external-claim waits): `bl next -n 0 --json | jq -e '.ok and ((.data.items | length > 0) or (.data.summary.activeClaims == 0))' >/dev/null` (filtering `.data.items` to targeted IDs when explicit selectors were supplied).
  - Non-`bl` source (GitHub Issues via `gh`, Linear, Markdown): equivalent read-only readiness check against the authoritative provider.
- **Default (neither `--wait` nor `--watch`):** if external `activeClaims > 0` may unblock remaining in-scope items, wait for readiness or settlement—via `until({ action: "start", condition: "<ready-or-settled check>", intervalSeconds: 15, timeoutSeconds: 300, label: "wait for unblocked items" })` (end the turn) when `until` is available, or `bl next -n 0 --wait --exit-when-settled --timeout 5m --json` for `bl` outside Pi. Once settled (`empty`, `all-blocked`, or no eligible targeted items remain), finish.
- **With `--wait`:**
  - If explicit item IDs were supplied and every targeted item is already terminal (`done`, `pr-open`, or `escalated`), finish instead of waiting.
  - If this run has **not** dispatched any work yet (queue started empty or only externally blocked): wait for ready in-scope work—via `until({ action: "start", condition: "<ready check>", intervalSeconds: <30|60-120>, timeoutSeconds: 14400, label: "wait for ready backlog items" })` (end the turn; `pi-loop` holds the iteration via `pi-until:busy` with zero idle LLM turns) when `until` is available, or `bl next -n 0 --wait --timeout 8m --json` (`bl`, passing a 10m Bash tool timeout so Claude Code does not kill it early) / bounded provider polling outside Pi. On wake, re-run reconciliation and dependency-graph inspection: if ready items exist, dispatch and supervise them; if the wait timed out with still no ready items, finish cleanly.
  - Once at least one worker has been dispatched and the wave has drained to 0 active workers and 0 ready items, fall through to the default settle/finish behavior above (exiting cleanly once settled so a wrapping `/loop` rolls over into a fresh session).
- **With `--watch`:**
  - If explicit item IDs were supplied and every targeted item is already terminal (`done`, `pr-open`, or `escalated`), finish instead of watching indefinitely.
  - Otherwise wait using the same non-blocking mechanism (`until` with `timeoutSeconds: 86400` in Pi, ending the turn; `bl next -n 0 --wait --timeout 8m --json` with a 10m Bash timeout or bounded provider polling outside Pi). On wake, re-run reconciliation and dependency-graph inspection and dispatch any ready items; if the watch timed out without new items, re-arm the wait and continue until interrupted.

Stop when all targeted or open eligible items are delivered, blocked on genuine external/human blockers, or escalated (and no workers remain, unless `--watch` is active, or when `--wait` times out with no ready work). Prune completed entries from `~/.local/state/backlog-supervise.json` and print a compact summary table: Item, Source, Delivery (landed commit / PR URL / branch), Outcome (`done` / `pr-open` / `blocked` / `escalated`), and any retained worktrees or panes with reasons (or a brief idle note when `--wait` timed out with 0 items dispatched).

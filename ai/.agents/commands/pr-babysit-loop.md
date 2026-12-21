---
description: Keep selected PRs green and address feedback until ready to merge
argument-hint: '[pr-number | gh-search-qualifiers...] [--reviewer login[,login...]]...'
---

Repeat `pr-babysit` passes with `$ARGUMENTS` until every selected PR is `READY` or stopped. That command defines selection, authorization, worktrees and workers, conflict, CI, feedback, and reviewer handling, and each pass's report; follow it exactly on every pass, except that this command owns repetition. Drop finished and stopped PRs from later passes.

Between passes, choose the wait mechanism by harness and what is pending:

- In a standalone Pi session (outside `/loop`): when pending CI is the only blocker, end the turn on `until` with a side-effect-free condition that exits 0 once no check is pending (`test "$(gh pr checks <n> --repo <owner/repo> --json bucket --jq '[.[] | select(.bucket == "pending")] | length')" = 0`, joined with `||` across PRs, `intervalSeconds: 60`, bounded by the remaining idle time) so you wake as soon as CI settles; when only human review is pending, use `wait_then_continue` (15 minutes, bounded by remaining idle time) to release active execution while preserving the session.
- Outside standalone Pi, or while running inside `/loop`: do not defer; while CI is pending, block on `gh pr checks <n> --watch --fail-fast` under a command timeout of at least five minutes, and wait fifteen minutes while only human review is pending.

Stop a PR after two hours of inactivity, not two hours since launch. A head change, external review or comment, or actual CI or thread-state transition resets that PR's idle timer. The agent's own comments and review requests and unchanged polling do not reset it. Report an idle timeout as paused awaiting review or CI (or name the actual blocker), not ready.

Persist each PR's `last_activity_at` (UTC) and last observed head, CI, review, comment, and thread state in `~/.local/state/pr-babysit-loop.json`, keyed by `<owner>/<repo>#<pr>`. Read and write state only with `pr-loop-state babysit get <key>`, `pr-loop-state babysit set <key>` (JSON object on stdin or `--json`), `pr-loop-state babysit delete <key>`, or `pr-loop-state babysit dump`; it preserves other entries and serializes concurrent writes, so never compose temp-file or `mv` chains against the state file. Initialize the timestamp when a PR is first observed only when no saved idle state exists. Save observed state after every pass, including the agent's own actions so they are not mistaken for external activity later. On resume or polling restart, compare against the saved state and retain the timestamp unless qualifying activity occurred; use the event time when available, not the restart time. Bound each wait by the remaining idle time.

Finish with the last pass's report. Say ready to merge only when every required condition is satisfied; do not merge.

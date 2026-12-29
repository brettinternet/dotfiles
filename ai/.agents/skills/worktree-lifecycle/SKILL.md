---
name: worktree-lifecycle
description: Create, adopt, inspect, and clean up agent git worktrees with Worktrunk and creation receipts.
---

# Worktree Lifecycle

## Creation

- Default every agent-created worktree to `<repo>/.worktrees/<name>`. Use another location only when the user or repository configuration explicitly specifies it.
- When you control worktree creation, use `mise exec worktrunk -- wt switch --create <branch> --base <base> --no-cd --format=json` instead of `git worktree` or harness-native isolation. Work from the returned path directly (do not call Claude's `EnterWorktree`, which relocates the session root and prompts outside `.claude/worktrees/`); repository `.config/wt.toml` hooks prepare it. Review and approve project hooks before unattended creation; do not bypass required setup merely for convenience.
- Harness-native isolation remains acceptable when the harness requires it or Worktrunk cannot support the task. Treat it as a fallback: record the created path and branch, and explicitly run any required repository setup and teardown that Worktrunk hooks would otherwise provide.
- For exact-SHA detached checkouts, when Worktrunk is unavailable, or when it cannot represent the required checkout, use `git worktree` and the same `.worktrees` default; explicitly run the repository's setup and teardown.

## Receipts and Adoption

- Before creating another worktree on task resume, inspect existing worktrees and their creation receipts. The personal Worktrunk `pre-start` hook records agent-created checkouts in `agent-creation.json` inside each checkout's `git rev-parse --absolute-git-dir`; it records harness, checkout path, branch, creation commit, session ID, transcript path, and optional loop ID/agent name. It does not mark human-created worktrees or backfill older ones. A failed hook leaves a checkout that needs inspection; do not blindly retry creation or manufacture a receipt.
- Preserve worktree-creation receipts in durable continuation state before changing sessions. A successor may adopt a recorded checkout only after verifying task/loop continuity against the original session evidence, confirming the previous owner and its delegated work are inactive, and matching the receipt to the live checkout path and branch. Reuse that checkout before creating another; record adoption in continuation state without overwriting the original receipt. A matching loop ID alone is not proof of continuity. Ambiguous ownership requires user approval, not silent replacement. Missing cleanup evidence blocks destructive cleanup, not otherwise authorized work that preserves existing changes.

## Cleanup and Safety

- Destructive Git cleanup is pre-authorized only for a verified non-primary session-owned worktree. Agents may discard its changes, remove it even when dirty or unmerged, and delete or move its associated local branch. This authorization includes the required `--force`; do not request separate approval for verified managed cleanup.
- Before Worktrunk cleanup, use `wt list --format=json` and the session's creation receipt (or one recovered through verified continuation, including the Git-local receipt) to verify the checkout path and branch; a listing or branch name alone is not ownership evidence. From a surviving checkout, use `wt remove <branch> --foreground --format=json` so repository pre-remove hooks stop owned services first. Use force/branch-deletion flags only within the verified cleanup authorization. At task completion, reconcile every adopted attempt and report any retained checkout with its reason.
- Run PR approval, Git cleanup, and ledger/state updates as separate tool calls so one approval cannot authorize unrelated actions and failures remain attributable.
- Never remove a worktree and delete its branch in separate Bash calls. If the worktree has already disappeared, its branch ownership cannot be re-established from the branch name; require approval or leave the branch in place.
- Require approval for primary or unknown checkouts. Never remove the default branch, remote branches, or anything explicitly marked user-owned or `keep`. If ownership cannot be verified, leave the path or branch in place and report it rather than working around the guard.
- Before restoring a tracked file to unblock a merge, inspect its diff and establish who owns the changes. Preserve them unless discarding them is authorized under the checkout ownership rules above.
- Plain Git worktrees are eligible for unattended destructive cleanup only from the session running inside that linked worktree; otherwise require approval or leave cleanup to the harness.

---
description: Independently verify one backlog item's change against its acceptance criteria
argument-hint: '<backlog-source|remote-ref> <item selector> [--base <ref>]'
---

Verify `$ARGUMENTS` as an independent checker following `verification-standard`. Never edit source, commit, push, change the item's status or criteria, or acquire a claim.

Use `backlog-source-workflow` to resolve the item. Verify its change in the current checkout when that is the item's worktree, otherwise in the worktree `bl changes <ID> --json` (or the provider) links. Read the item's intent, acceptance criteria, and Definition of Done, then the diff from `<base>` (default: the repository's default branch) to `HEAD`.

Record the verdict as one handoff under your harness session (`bl handoff <ID> - --session <S> --json`, or a provider comment) in the standard's record form, pinned to `HEAD`'s short SHA. Reread it, then stop.

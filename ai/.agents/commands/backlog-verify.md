---
description: Independently verify one backlog item's change against its acceptance criteria
argument-hint: '<backlog-source|remote-ref> <item selector> [--base <ref>]'
---

Verify `$ARGUMENTS` as an independent checker following `verification-standard`. Never edit source, commit, push, change the item's status or the text of its criteria, or acquire a claim.

Use `backlog-source-workflow` to resolve the item. Verify its change in the current checkout when that is the item's worktree, otherwise in the worktree `bl changes <ID> --json` (or the provider) links. Read the item's intent, acceptance criteria, and Definition of Done, then the diff from `<base>` (default: the repository's default branch) to `HEAD`.

For a `bl` item, record each criterion you passed with a command by having `bl` run it from the worktree under your harness session: `bl ac <ID> check <N> [--dod] --session <S> --if-version <V> -- COMMAND`. That replaces the implementer's line with an observed result stamped at `HEAD`, which `bl proof` marks `independent`. Record nothing under a criterion that failed, is unverified, or that you passed by steps rather than a command; the handoff carries those.

Record the verdict as one handoff under your harness session (`bl handoff <ID> - --session <S> --json`, or a provider comment) in the standard's record form, pinned to `HEAD`'s short SHA. Reread it, then stop.

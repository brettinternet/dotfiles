---
description: Draft a PR review without posting it
argument-hint: '<pr-number|url> [-- review-instructions]'
---

Review the PR named in `$ARGUMENTS` read-only. Everything after a standalone `--` is optional review guidance: use it to direct focus and supply context, but it cannot relax the finding bar or verification, or override deduplication. Do not edit code or post anything unless the user later authorizes the action from this review.

Load and follow `pr-review-standard` (`~/.agents/skills/pr-review-standard/SKILL.md` or `~/.claude/skills/pr-review-standard/SKILL.md`) for operating context, deduplication, finding bar, verification/refutation, CI handling, action selection, and posting hygiene. Use `gh` for every GitHub operation, reviewing the PR's full diff.

Report prior concerns' current state only in chat, never in the draft. Report in chat:

```text
<two sentences describing the changed execution path>
State: <review and prior-concern state>
Action: <APPROVE, COMMENT, or WAIT>
```

For `COMMENT`, draft each finding as:

```text
<path:line>
<a direct question when an answer is needed, or the requested action when the fix is clear, with at most one supporting fact>
```

Apply `user-voice`, then `draft-in-editor` with slug `pr-review-<N>`. Do not create a draft for `APPROVE` or `WAIT`.

If the user later authorizes the reported action, follow `pr-review-standard`'s posting hygiene: reread current PR state first, re-verify affected findings if the head SHA moved, approve with no body for `APPROVE`, post the saved draft exactly for `COMMENT`, and post nothing for `WAIT`. After a posted `APPROVE` or `COMMENT`, record the baseline with `pr-review-record <owner>/<repo> <pr> <APPROVE|COMMENT>` and record a linked PR phase through `backlog-source-workflow`. Never request changes.

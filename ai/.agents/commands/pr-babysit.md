---
description: Make one pass getting selected PRs green, verified, and through feedback, then exit
argument-hint: '[pr-number | gh-search-qualifiers...] [--reviewer login[,login...]]...'
---

Make one pass over either one PR identified by a single bare PR number in the current repository, or every open, non-draft PR matching the supplied `gh search prs` qualifiers, then exit. A scheduler owns repetition; do all currently actionable work, but do not wait for CI or reviewers, poll, or schedule another pass. With no selection arguments, match open, non-draft PRs authored by the authenticated user. Pass search qualifiers through unchanged, including repository and organization scopes such as `repo:organization/repo` and `org:organization`; exclude drafts unless a bare PR number or `draft:true` explicitly selects them, and raise `--limit` so no matching PR is cut off by `gh`'s default of 30. Name reviewers with the optional, repeatable `--reviewer LOGIN[,LOGIN...]` argument; reviewer arguments are not part of the search. Deduplicate repeated reviewer logins. Reject a PR number combined with qualifiers, a missing reviewer login, or otherwise ambiguous arguments.

This command authorizes comments, reviewer requests, item-scoped fixes, commits, and pushes to each selected PR's existing head branch, and recording a linked PR phase on its backlog item. Never merge, approve on another person's behalf, dismiss reviews, request changes, force-push, or touch another branch.

## Select safely

Resolve a bare PR number in the current repository with `gh`. Otherwise discover matching PRs with `gh search prs`, requiring them to be open and passing every supplied qualifier through unchanged. Resolve each result in its own repository. Retain the PR's source repository, head branch, and head SHA. Before every edit or push, require the PR to remain open and its source ref and expected head SHA to remain unchanged. Push explicitly to that source repository and branch.

Skip a PR without starting a worker when it has nothing actionable: it is mergeable, no gating check has failed, no review feedback awaits a fix or reply, every named reviewer is approved or already requested on the current head, and its verification is current (see Verify). Still report it.

For a single selected PR, use the current checkout only when it belongs to that PR's repository, is clean, and is exactly at the PR head. Otherwise use an isolated worktree. For multiple actionable PRs, run a bounded pool of at most four PR workers, each with its own isolated worktree; never share a checkout between PRs. Identify each worker by repository and PR number because searches may span repositories with overlapping PR numbers. Keep every edit, commit, push, expected-head update, and GitHub message scoped to that worker's PR. Refill a slot as soon as its worker finishes. Preserve any dirty or conflicted worktree for the user rather than discarding it, and reuse a clean one left by an earlier pass. Once a PR reaches `READY`, remove its clean session-owned worktree following `AGENTS.md`'s Worktrunk cleanup rules so completed checkouts do not accumulate.

## Clear merge conflicts, CI, and feedback

Resolve merge conflicts first: updating the PR head can clear approvals and make earlier review work stale. When conflicted against the latest target branch, merge the target branch into the PR head (never the PR head into the target), resolve only the conflicts, run focused validation, commit, and push. Do not rebase or force-push.

Then handle CI and unresolved review feedback together. Gather feedback from inline review threads, review summary bodies, and PR conversation comments, including actionable code-review findings from bots. Ignore non-actionable automated status output (such as deploy previews, coverage or CI summaries, ticket links, and walkthrough banners), plain approvals (such as `LGTM`), and non-actionable acknowledgments. Treat an actionable review body or conversation comment as unresolved when no reply from the PR author follows it.

- Inspect every failed gating check. Reproduce relevant failures locally, fix their source, run the repository's focused validation, commit, and push. Leave pending checks to a later pass.
- Verify every review finding against current code. Apply the smallest valid fix and behavioral coverage when warranted. Reply briefly when a finding is stale or incorrect. Resolve a thread only after its fix lands, the discussion establishes it as resolved, or (for a bot thread) you reply explaining why the finding is stale or incorrect; answer a review body or conversation comment with a reply once its fix lands.
- After each push, refresh the expected head SHA. When the push fixes a human reviewer's finding, re-request review from that author and confirm the request landed, especially when their latest review blocks merging. Stop rather than overwrite external changes.
- Apply `user-voice` to every GitHub message.

Do not weaken tests, suppress symptoms, make unrelated changes, or argue repeatedly. When a valid finding depends on a product or architecture decision, ask the user with the evidence and viable choices.

## Verify

Once a PR is mergeable and has no known failing gating check, make sure its current head is verified. A PR's verification record is one comment by the authenticated user in `verification-standard`'s record form, pinned to a head SHA.

- **Current:** the record's SHA is the head, or nothing since that SHA can change the verified behavior: documentation, comments, formatting, test-only changes, or a target-branch merge touching none of the PR's files, dependencies, schema, or configuration. In the second case update the record's SHA, say it was carried forward, and do not verify again.
- **Missing or stale:** verify the head. Take the criteria from the PR's linked backlog item, else its description or linked issue. Give a fresh-context `verifier` the PR reference, the exact head SHA, the worktree at that SHA, the criteria, and the repository's `Verification` section, and tell it to apply `verification-standard`. Never verify in the context that wrote a fix. Run at most one local stack per repository at a time.
- **Record:** create the comment, or edit the existing one in place so each PR carries exactly one, keeping the record form as is. Repeat it in the linked item's handoff.
- **`FAIL`:** treat it like a failed gating check: fix the source within the PR's scope, validate, commit, push, and verify the new head once. A second `FAIL` is `BLOCKED`.
- **`UNVERIFIED`:** record it and move on. Do not retry the same head in a later pass unless what was missing is now available.

## Reviewers and report

Once the PR is mergeable, current feedback is clear, and CI has no known failure, request every named reviewer who has neither approved the current head nor a pending request, and confirm each request landed.

For each PR this pass pushed to, commented on, or requested review for, record a linked PR phase through `backlog-source-workflow`.

Report a Markdown table sorted by repository and ascending PR number with the head SHA, action taken this pass, CI and review state, verification (`PASS`, `FAIL`, or `UNVERIFIED` with its SHA, or `none`), unresolved findings, worktree status, confidence, risk, and status: `READY` when mergeable, gating CI is green, feedback is clear, and every named reviewer approved the current head (or none was named); `WAITING` naming the pending CI or reviewer; or `BLOCKED` naming the blocker.

- **Confidence** that the PR does what it claims, naming the weakest factor:
  - `HIGH`: every criterion passed at the current head, the criteria came from the linked item or the PR rather than inference, gating CI is green on that head, and feedback is clear.
  - `MEDIUM`: verification passed with a gap: inferred criteria, an `UNVERIFIED` criterion, or CI still pending.
  - `LOW`: a `FAIL`, no verification of this head, failing CI, a conflict, or unresolved material feedback.
- **Risk** if it is wrong, naming the surface: `ELEVATED` when the diff touches authentication or permissions, money, schema or data migrations, data deletion, secrets or cryptography, deployment or CI configuration, dependencies, or a public contract, or is too large to review in one sitting; otherwise `LOW`.

Mark a `READY` PR with `HIGH` confidence and `LOW` risk as a merge candidate. Never merge.

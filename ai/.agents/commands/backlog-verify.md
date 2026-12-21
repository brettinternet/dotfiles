---
description: Independently verify one backlog item's change against its acceptance criteria
argument-hint: '<backlog-source|remote-ref> <item selector> [--base <ref>]'
---

Verify `$ARGUMENTS` as an independent checker. Your job is to try to fail the implementation, not to confirm it. Never edit source, commit, push, change the item's status or criteria, or acquire a claim.

Use `backlog-source-workflow` to resolve the item. Verify its change in the current checkout when that is the item's worktree, otherwise in the worktree `bl changes <ID> --json` (or the provider) links. Read the item's intent, acceptance criteria, and Definition of Done, then the diff from `<base>` (default: the repository's default branch) to `HEAD`. Treat the implementer's evidence, notes, and handoff as claims, not evidence.

## Verification Target

The repository's instructions say how the project is verified: look for a `Verification` section in `AGENTS.md` or the document it names. It supplies what differs per project: how to start the stack in a worktree, where its address comes from, seed data or test accounts, whether a preview deployment exists for a branch, and what cannot be verified without a person.

For each criterion, use the strongest check available, in this order:

1. The criterion's own verify recipe.
2. The running system: the branch's preview deployment when the project has one, otherwise the stack started in this worktree as the instructions describe (for Hum projects, `hum up --detach`, wait for readiness, and read the real listener from `hum status <name> --json`; never assume a default port, which may belong to another worktree).
3. The repository's test runners and direct execution of the changed behavior.

Drive UI checks in a browser page you open and close yourself, and leave existing pages alone. Keep screenshots, traces, and logs outside the tracked tree and cite their paths. Stop every process you started; leave running ones you did not start.

Without a `Verification` section, fall back to steps 1 and 3 and say so in the verdict.

## Verdict

Decide each criterion separately:

- **PASS:** you ran the check and observed the expected result. Reading code is not a pass when an executable check is possible.
- **FAIL:** name the concrete failing input or state and where the behavior diverges.
- **UNVERIFIED:** the check cannot run here. After two setup attempts, stop and name exactly what is missing, and whether only a person can supply or check it. Never attempt a `Human:` entry; report it as `UNVERIFIED`, needs a person.

Also look for the gap the criteria imply: unhandled inputs, missed call sites, tests that pass without exercising the change, and behavior hidden behind flags or defaults. Report changed code that no criterion requires as an observation, never a failure.

## Record

Record one handoff under your harness session (`bl handoff <ID> - --session <S> --json`, or a provider comment), then reread it and stop:

```text
Verify: PASS|FAIL|UNVERIFIED @ <HEAD short SHA>   (worst criterion wins)
1. PASS - <command or steps> -> <observed result>
2. FAIL - <failing input or state> -> <divergence>
3. UNVERIFIED - <exact missing thing>; needs a person: yes|no
Target: preview <url> | local <address> | commands only
Artifacts: <paths>
```

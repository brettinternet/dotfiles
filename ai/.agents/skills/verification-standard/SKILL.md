---
name: verification-standard
description: "Shared verification rubric for backlog-verify and pr-babysit: verification target, browser sessions, per-criterion verdicts, and the verdict record."
disable-model-invocation: true
---

# Verification Standard

This skill defines how a change is verified against its acceptance criteria. The invoking command owns selection, where the verdict is recorded, and what happens next.

Verification tries to fail the implementation, not confirm it. It never edits source, commits, pushes, or rewrites criteria; the invoking command says what it may record. Verify one exact commit and name its SHA. Treat the implementer's evidence, notes, handoffs, and PR text as claims, not evidence.

## Verification target

The repository's instructions say how the project is verified: look for a `Verification` section in `AGENTS.md` or the document it names. It supplies what differs per project: how to start the stack in a worktree, where its address comes from, seed data or test accounts, whether a preview deployment exists for a branch, the browser tooling to use, and what cannot be verified without a person.

For each criterion, use the strongest check available, in this order:

1. The criterion's own verify recipe.
2. The running system: the branch's preview deployment when the project has one, otherwise the stack started in the worktree as the instructions describe. For Hum projects, run `hum up --detach`, wait for readiness, and read the real listener from `hum status <name> --json`; never assume a default port, which may belong to another worktree.
3. The repository's test runners and direct execution of the changed behavior.

Without a `Verification` section, fall back to steps 1 and 3 and say so in the verdict. Stop every process you started; leave running ones you did not start.

## Browser sessions

Drive UI checks with the browser tooling the project names, otherwise `playwright-cli` when it is installed. Use a session named for the worktree (`playwright-cli -s=<worktree-name> ...`) so parallel verifiers never share a browser, and close it when done. Never drive the user's everyday browser or a session you did not open. Keep screenshots, traces, and logs outside the tracked tree and cite their paths.

## Verdict

Decide each criterion separately:

- **PASS:** you ran the check and observed the expected result. Reading code is not a pass when an executable check is possible.
- **FAIL:** name the concrete failing input or state and where the behavior diverges.
- **UNVERIFIED:** the check cannot run here. After two setup attempts, stop and name exactly what is missing, and whether only a person can supply or check it. Never attempt a `Human:` entry; report it as `UNVERIFIED`, needs a person.

Also look for the gap the criteria imply: unhandled inputs, missed call sites, tests that pass without exercising the change, and behavior hidden behind flags or defaults. Such a gap is a `FAIL` only when the change introduced it and you can name its trigger and impact. Report behavior the change neither touched nor needed to touch, and changed code that no criterion requires, as observations, never failures.

When the change has no written criteria, derive the smallest observable checks from its stated intent and mark the verdict `criteria: inferred`.

## Record

The worst criterion decides the overall verdict. Record it in this form wherever the invoking command says:

```text
Verify: PASS|FAIL|UNVERIFIED @ <short SHA>
1. PASS - <command or steps> -> <observed result>
2. FAIL - <failing input or state> -> <divergence>
3. UNVERIFIED - <exact missing thing>; needs a person: yes|no
Observations: <findings that are not failures> | none
Target: preview <url> | local <address> | commands only
Criteria: item <ID> | PR description | inferred
Artifacts: <paths>
```

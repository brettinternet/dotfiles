# AI agent setup

Shared config for Claude Code, Pi, and Codex. Off by default; select per machine in `~/.envrc`:

```sh
export DOTFILES_AI_TOOLS=all   # or pi,claude,codex | none
make ai                        # install/refresh; deselected tools are removed
make uninstall-ai              # remove everything managed; local settings kept
```

Selecting Pi installs the `dcg` destructive-command guard. Claude relies on `auto` permission mode and Codex on its sandbox.

## Layout

| Path | Purpose |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | shared instructions and delegation policy |
| `manifest.yaml` | models, launchers, per-profile model assignments |
| `mcp.json` | shared user-scope MCP servers synced to Pi, Claude, and Codex |
| `agents/<role>.md` | subagent prompts → `~/.{pi/agent,claude,codex}/agents/` |
| `.agents/skills/`, `.agents/commands/` | skills (commands render as skills; Pi completes the options in `argument-hint`, so list fixed values as `[--flag a|b]`) |
| `pi/`, `claude/` | harness config |
| `project/` | project defaults (e.g. `.mcp.json`) |

Generated files are outputs: edit the source here, then `make ai` or `ai-config generate`.

## Profiles and launchers

```sh
ai-config use codex           # ChatGPT subscription models
ai-config use openrouter      # needs OPENROUTER_API_KEY
ai-config generate --check

p list
p fast
p oracle --no-session "Review this design"
p solo --continue             # no subagent tools
```

In `manifest.yaml`, models are `[alias, thinking]`:

```yaml
profiles:
  codex:
    parent: [codex-astra, medium]        # interactive model
    enabled: [codex-luna, codex-sol]     # model cycling
    defaultSubagent: [codex-sol, high]
    agents:
      reviewer: [codex-astra, high]      # standalone Codex/Claude agents use these too
```

## Pi packages and MCP

```sh
pi-profile use <name>         # after editing pi/profiles/common.json
make update-pi                # update packages + model catalogs, then restart Pi
pi mcp list                   # then /reload
```

User-scope MCP servers live in [`mcp.json`](mcp.json) and are synced by `make ai` (`install-mcp`) to Pi (`~/.pi/agent/mcp.json`, preserving personal entries), Claude (`claude mcp add --scope user`), and Codex (`codex mcp add`). This attaches `chrome-devtools` to `http://127.0.0.1:9222` across all three harnesses — start the browser through Chromium Default with remote debugging ([darwin/README.md](../darwin/README.md#remote-debugging-of-the-everyday-browser)).

For project-scoped MCP servers, copy entries from `project/.mcp.json` into `.mcp.json` or `.pi/mcp.json`.

## Command approvals (Pi)

Pi's `dcg-guard` extension runs dcg on shell commands. `ai/dcg/config.toml` enables history and a blocked-command log; review past ASK/deny events with `dcg history stats` or `~/.local/share/dcg/blocked.log`. Run `dcg doctor` to check wiring.

## Directory access

Pi’s `/access` grants below are **Pi-only**, not DCG CLI commands. For Claude,
use `/add-dir /abs/path` or launch with `claude --add-dir /abs/path`. For Codex,
`codex --add-dir /abs/path` adds a writable directory to its sandbox.

`dcg-guard` limits Bash `cd` to the session root and keeps `rg`/`grep` off sensitive directories (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/sops`, `~/.kube`, `/etc`). It is a command guard, **not a sandbox**.

```text
/access allow /abs/path
/access allow --permanent "/abs/path with spaces"   # ~/.pi/agent/access.json
/access list
/access revoke /abs/path
```

Blocked commands prompt **Deny / Allow once / Allow for this session / Allow permanently** (snapping non-sensitive paths inside a Git repo to the repo root; permanent allow is omitted for sensitive paths). Session grants survive `/reload` and resume, not forks.

Under `--sandbox dev` or `ops`, a session grant also lets the session write there; a permanent one does not. Permanent write roots go in `profiles.<profile>.allowWrite` in [`pi/sandbox.json`](pi/sandbox.json).

## Agents

`explore`, `executor`, `verifier`, `reviewer`, `oracle`, plus Pi's `researcher`.

## Verification

`backlog-refine` writes a verify recipe into every acceptance criterion, `backlog-supervise` delivers an item only after a fresh `backlog-verify` session passes it, and `pr-babysit` keeps each PR's head verified and reports confidence and risk. All of them follow the `verification-standard` skill. What differs per project lives in a `Verification` section of that repository's `AGENTS.md`:

```markdown
## Verification

- Target: local. `hum up --detach` starts db, api, and web; read the web address from `hum status web --json`.
- Seed: `task db:seed` creates `demo@example.com` / `demo`.
- Preview: none.
- Browser: `playwright-cli`; sign in with the seeded account.
- Needs a person: Stripe live-mode checks, push notifications on a device.
```

A project with per-PR previews names where the URL comes from instead (`Target: preview; URL from the Vercel check on the PR`). Without the section, verifiers fall back to recipes and test runners.

Browser checks use `playwright-cli` (`npm:@playwright/cli` in the darwin mise fragment). `make ai` links the skill that ships with the installed CLI version into each enabled harness, so projects only describe their own sign-in flow and seed data.

A local target is only trustworthy when each worktree has its own ports and data. Generate them in the project's `.config/wt.toml` and let Hum read the result through `environment.files` (Hum's `examples/worktrees` is the runnable reference):

```toml
[pre-start]
env = "printf 'PORT=%s\nDATABASE_URL=postgres://localhost/app_%s\n' {{ branch | hash_port }} {{ branch | sanitize_db }} > .env.local"
db = "createdb -T app_dev app_{{ branch | sanitize_db }}"

[post-remove]
db = "dropdb --if-exists app_{{ branch | sanitize_db }}"
```

Keep `.env.local` out of `.worktreeinclude`, or every worktree inherits the primary checkout's port.

### Supervising

`backlog-supervise` does its mechanical steps through `supervise`, which prints one JSON object per call and refuses rather than guesses:

| Command | Does |
|---|---|
| `supervise launch <repo> <ID> --run <run> --branch <branch>` | Claims the item, creates the worktree, starts the worker on `backlog-implement`, and keeps its lease alive |
| `supervise verify <repo> <ID>` | Starts a fresh verifier in the worker's worktree and tab |
| `supervise verdict <repo> <ID>` | Prints the verdict covering the worktree's `HEAD`; exits 1 until there is one |
| `supervise land <repo> <ID> --session <its session>` | Merge mode: rebases, reruns the stale recorded proofs on the rebased tip, merges that tip unchanged, and marks the item done |
| `supervise retire <repo> <ID> <outcome>` | Files an item that ended any other way |
| `supervise ledger get\|merge\|dump` | Reads or updates the in-flight entries |

`land` refuses unless a session other than the worker's and the supervisor's recorded `Verify: PASS` for the patch at the worktree's `HEAD`. What a supervised worker may do is the **Supervised run** part of `backlog-implement`; `supervise launch` adds only the run's session, worktree, and branch.

| File in `~/.local/state` | Holds |
|---|---|
| `backlog-supervise-ledger.json` | One entry per in-flight item, keyed by primary checkout and ID |
| `backlog-supervise-history.jsonl` | One line per finished item: worker and verifier model, outcome, verify rounds, nudges, proof counts, and what its Pi worker and verifier sessions cost |

Outcomes and cost per worker model (rows written before the cost fields count as zero cost):

```sh
jq -s 'group_by(.model)[] | {model: .[0].model, items: length, done: (map(select(.outcome | IN("done", "merged"))) | length), verify_rounds: (map(.verify_rounds) | add), nudges: (map(.nudges) | add), worker_cost: (map(.worker_cost // 0) | add), verify_cost: (map(.verify_cost // 0) | add)}' ~/.local/state/backlog-supervise-history.jsonl
```

## Named launches

```sh
agent alice                           # Pi in this terminal
agent alice --preset fast             # Pi with a manifest launcher preset
agent bob -k claude                   # or -k codex, or -k auto (match caller)
agent alice -- --session-id alice     # native args after --
agent alice -s down                   # Herdr split
agent "Auth review" -t                # new tab
agent alice -w maintenance -t review  # workspace by label + cwd
agent alice -w maintenance -t review --reuse-pane   # replace alice
agent alice -t -p 'Review this diff' --close-on-done --retain-for 30m
agent alice -t -p 'Review this diff' --wait          # until process exits
agent alice -t -e APPRISE_URLS -n     # dry-run JSON plan
agent --list | --status alice | --close alice
agent --wait-any alice bob --timeout 4m              # wait for first state transition or exit
agent --wait-any alice --until absent                # wait strictly until alice exits/closes
agent --wait-any alice bob --timeout 0s --exit-on-timeout  # poll once; exit 124 if still working
```

Use `-p`, not a native prompt arg, with Herdr placement. `agent` runs against `herdr-core` (`HC_TERMINAL_ID`/`HC_TERMINAL_SOCKET`, with `herdr-app` layout/focus when open). `--wait` returns 0 on exit; it is not a success code. Ctrl-C detaches; SIGTERM under `--wait` closes the terminal. For non-agent commands use `hc run --bg` or `pane`. See `agent --help`.

Scheduled jobs (Noon):

```sh
agent-job launch review '/skill:pr-review repo:{repo} author:{env:AUTHORS}' \
  "gh pr list --json number,headRefOid --jq 'if length == 0 then empty else tojson end'"
agent-job launch --daily babysit '/skill:pr-babysit-loop'
agent-job launch --pr '/skill:pr-review {pr}' review '/skill:pr-review repo:{repo}' GATE
agent-job close review
```

The gate prints a work fingerprint (one line per item lets merged or aged-out items drop without re-triggering); empty or unchanged output skips the run. Focused panes are never closed.
With `--pr`, `noon run review --data '{"pr":123}'` runs the `--pr` prompt once as agent `review-123`,
ignoring the gate and its fingerprint, and fails rather than skipping when that agent is busy or focused.
With `--serial-pr`, scheduled passes drain unseen gate PRs one at a time in fresh passes by default
(re-checking the gate before each subsequent PR, checkpointing gate state per PR, and retaining only
the last pane); set `REVIEW_MODE=parallel` in a repo's `.git/noon.d/pr-agents.env` to run all
matching PRs in one pass instead.
One-pass jobs retain completed panes for `AGENT_RETENTION` (default `30m`), overridden by
`BABYSIT_RETENTION` or `REVIEW_RETENTION` (`pr-agents.env` defaults `REVIEW_RETENTION` to `5m`). Configure these in each repo's `.git/noon.d/pr-agents.env`;
`ai/noon/pr-agents.env` is the template. Durations accept integer `s`, `m`, or `h`; `0s` closes immediately.
Manual closure after observed completion succeeds. New work resets retention, and identity changes or
unknown states cancel auto-close. A blocked agent prints a `"blocked": true` result once per episode and
keeps waiting; `agent-job` forwards it to `noon-notify`, and the job succeeds once the answered turn finishes. At expiry, a focused pane is left open for manual closure.
Continuing a completed pass from its focused pane ends the job successfully and leaves the pane to you.
The Noon job stays running through retention; `AGENT_JOB_TIMEOUT` (default `3h`) must cover work plus
retention, and `serve.max_concurrent_runs` in `~/.config/noon/config.yaml` bounds total concurrent jobs across repos. Daily jobs still wait for process exit and ignore retention.

Set `REVIEW_INSTRUCTIONS` in a repo's `.git/noon.d/pr-agents.env` to pass project-specific review
guidance to the Noon PR review job (for longer rubrics, point it at a file such as `.git/noon.d/review-instructions.md`).

## Herdr

`herdr-core` (`hc` / `herdr-app`) tracks agent lifecycle natively through OSC 7501/7577 (Pi reports via `pi-agent-state` in `pi-extensions`):

```sh
hc server status
```

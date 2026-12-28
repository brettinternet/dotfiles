# Agent Containment & Boundary Gating Design

Status: **Draft for review** (rev 3, 2026-12-28)

Scope: Autonomous, low-friction safety controls for Pi (and sibling harnesses) across macOS (`baja`, `pdq`, `ps`) and Linux (`harambe`).

Rev 2 changes: adds a threat model, replaces target-level boundary prompts with task envelopes, replaces the allow-default Seatbelt sketch with deny-default requirements after probing it, adds snapshot-based recovery and prompt telemetry, and reorders the rollout.

Rev 3 changes: records the `@anthropic-ai/sandbox-runtime` evaluation (5.3), restates requirement 1 as an outcome, starts `worker` at a domain allowlist (Decision D), and corrects two rev 2 probe rows (`launchctl`, Herdr).

## 1. Problem & Baseline

### 1.1 Prompts before `8e093e5`

An audit of 30 days of Pi usage (~34,430 `dcg`-evaluated commands across 912 sessions) showed **~588+ interactive approval prompts** (~20/day, spiking to ~40+/day in the final week) with only **12 denials**, a **~98% approval rate**:

| Prompt source | Prompts | Share | Root cause |
| --- | ---: | ---: | --- |
| Directory-access guard (`dcg-guard.ts`) | 410 | 70% | Read-only `rg`/`grep` across `~/dev/me/*` + per-subdir fragmentation |
| `dcg` unverified `heredoc.*` rules | ~106 | 18% | Static parser couldn't verify inline `python3`, `bun -e`, `tar \| ssh` |
| `dcg` `evaluation-deadline` | 44 | 7% | Analysis budget exhausted on multi-line scripts |
| `dcg` `core.git:*` | ~29 | 5% | `git checkout -- bun.lock` in supervised worktrees + `branch-dynamic-token` false positives |

Commit `8e093e5` removed most of that noise (search scoping, Git-root snapping, `warn` for unverified heuristics, local `analysis_incomplete` auto-allow, supervised worktree ownership).

### 1.2 After `8e093e5` (5 days, 11,244 commands)

`dcg` denied 52 commands. At most 23 of those could prompt (`heredoc.*` 14, `core.git:*` 5, `evaluation-deadline` 4), about 5/day; the other 29 were hard blocks returned to the agent. The sampled denials were parser false positives on ordinary work: `python3` heredocs editing a worktree file, `playwright-cli eval`, `printf | ssh "$h"` smoke tests.

Directory-access prompts could not be measured, because approvals are not logged. That gap is itself a finding (see Decision G).

### 1.3 Boundary traffic that is silent today

Rev 1 proposed prompting on every off-box crossing. Measured over the last 30 days (24 active days, 45,851 commands, from `dcg history export` with command-position matching):

| Currently silent | Commands | Detail |
| --- | ---: | --- |
| `ssh` / `scp` / `rsync` | 1,106 | `harambe` 635, `pdq` 215, `ps` 95, `sienna` 21, variable host (`"$h"`) 113 |
| `git push` | 413 | 367 of 455 pushes are `origin main`; 406 run from primary checkouts; 12 are force-pushes or remote ref deletions |
| `gh` mutations | 71 | `pr merge` 33, `workflow run` 18, `run rerun` 8, `pr ready` 6, `repo rename` 5 |

That is a **median of 63 boundary commands per active day (peak 246)**. Gating them per target would multiply prompts roughly tenfold, and a 30-minute `ssh:harambe` lease used ~26 times a day is the same rubber stamp in a new place.

### 1.4 What is structural

- Command-string inspection cannot be the autonomy boundary. The syntax space of compound shell, Python, and Bun is unbounded, so static guards either miss mutations or recreate alert fatigue.
- "Off-box" is the wrong prompt trigger. Routine pushes and SSH are the work; only a small irreversible subset deserves attention.
- Prompt count is unmeasured, so no target in this document is verifiable until Decision G lands.

---

## 2. Threat Model

Two different threats need different controls. Mixing them is what produced both the noise and the gaps.

| | A. Accident | B. Hostile or injected agent |
| --- | --- | --- |
| Example | `git checkout -- .` over unsaved work, `> "$out"` with an empty variable, `rm` in the wrong directory | Prompt injection from a fetched page or PR body exfiltrates a token or pushes malicious code |
| Agent behaviour | Honest; does not obfuscate | Adversarial; will use any reachable capability |
| Effective control | Write confinement + automatic recovery | Kernel sandbox + credentials absent from the box + egress limits |
| Command inspection | Acceptable as a seatbelt | Worthless |
| Human prompts | Not needed when the action is recoverable | Not a defence; a hostile action is not labelled |

Coverage by profile:

- **`worker`** defends against A and B. It runs unattended on content it did not author, so it holds no credential worth stealing.
- **`dev`** defends against A, and keeps secrets at rest unreadable. It deliberately holds push and SSH capability for its envelope, so it is **not** a boundary against B.
- **`ops`** defends against A only, with the operator present.

Non-goals: preventing damage on a remote host once SSH to that host is in the envelope (mitigate on the host: unprivileged user, backups), and treating any sandbox as unbypassable while host-side programs execute workspace-controlled files (`.git/hooks`, `mise.toml`, `.envrc`, `.pi/extensions`).

---

## 3. Architecture

Principles, in priority order:

1. **Contain with the kernel.** Filesystem, credential, and socket limits that do not depend on parsing.
2. **Recover instead of asking.** If an action can be undone automatically, snapshot and allow.
3. **Authorize the task, not the command.** Remote capability is declared once per repo or run as an envelope.
4. **Prompt only for irreversible actions.** Everything else is silent or a hard block the agent corrects itself.
5. **Log every prompt.** A prompt that is always approved is a bug to fix.

```text
  Pi tool call (bash / herdr_job)
         │
         ▼
  ┌───────────────────────────────┐
  │ Ring 1: recover or block      │── unrecoverable local footgun ──► HARD BLOCK (agent self-corrects)
  │ (dcg-guard + dcg)             │── destructive but recoverable ──► SNAPSHOT, then continue
  └──────────────┬────────────────┘
                 ▼
  ┌───────────────────────────────┐
  │ Ring 2: envelope gate         │── no boundary crossing        ──► run
  │ (local check in dcg-guard)    │── crossing inside envelope    ──► run, audited
  │                               │── irreversible crossing       ──► PROMPT (always)
  │                               │── outside envelope            ──► PROMPT once (dev) / BLOCK (worker)
  │                               │── target not literal          ──► HARD BLOCK (use a literal target)
  └──────────────┬────────────────┘
                 ▼
  ┌───────────────────────────────┐
  │ Ring 0: kernel sandbox        │   Writes confined to workspace + temp.
  │ (Seatbelt / bwrap)            │   Secrets, sockets, and services denied by default.
  └───────────────────────────────┘
```

### Ring 0: kernel sandbox

Deny-default for reads under `$HOME`, writes everywhere, Mach services, and Unix sockets, with explicit allows per profile. Requirements are in section 5.

### Ring 1: recover or block

- Destructive Git on a working tree (`checkout --`, `restore`, `reset --hard`, `stash drop`, `clean`, branch force-delete) takes a snapshot first, then runs (Decision E). No prompt.
- `rm` stays redirected to `trash`; variable-derived deletion targets and protected roots stay hard blocks.
- Operations no snapshot can undo (`git clean -x` on ignored files, `reflog expire`, `gc --prune=now`) are hard blocks with guidance.
- Rules whose only harm Ring 0 already confines are retired in sandboxed profiles (Decision F).

### Ring 2: envelope gate

A boundary crossing is classified into `kind + target` (`ssh:harambe`, `push:origin/main`, `gh:pr-merge`) and checked against the session's envelope locally. The broker is contacted only when a prompt is needed.

| Crossing | Inside envelope | Outside envelope |
| --- | --- | --- |
| Routine and reversible: non-force push, SSH to a host, `gh pr merge/ready/comment`, `gh workflow run` | Silent, audited | `dev`: prompt with `Once` / `This session` / `Always for this repo`. `worker`: hard block |
| Irreversible or repo-wide: force-push, remote branch or tag deletion, `gh repo delete/rename/archive`, `gh release delete` | Prompt every time, `Once` only | Same |
| Target not literal (`ssh "$h"`) | Hard block: "use a literal host" | Same |

These crossings were 12 pushes and 5 repo renames in 30 days, so this row costs well under one prompt a day.

---

## 4. Trust Profiles

Selected at launch via `ai/.bin/agent`, `backlog-supervise`, or `noon`.

| | `worker` | `dev` (default) | `ops` (opt-in) |
| --- | --- | --- | --- |
| Callers | `backlog-supervise` workers and verifiers, `noon` PR review | Interactive `p` / `agent` sessions | Homelab deploys, `.dotfiles` system installs |
| Threats covered | A + B | A, secrets at rest | A |
| Sandbox scope | Whole Pi process | Shell subprocesses (`bash`, `herdr_job`) | Shell subprocesses, broad |
| Writes | `<worktree>`, temp, package caches | `<repo>` or `<worktree>`, temp, package caches | Broad or host-scoped |
| Secret files | Denied | Denied | Available |
| SSH agent, Keychain | Denied | Allowed (needed by the envelope) | Allowed |
| Environment | Provider credential only | Provider keys and tokens scrubbed; envelope may re-admit named variables | Inherited |
| Docker socket, `launchd`, AppleEvents | Denied | Docker allowed; `launchd` and AppleEvents denied | Allowed |
| Envelope | Empty: commits locally; supervisor or human pushes | Saved per repo + session grants | Time-boxed `/grant` host leases |
| Expected prompts | 0 | Under 1/day once envelopes are seeded | 1 per ops window |

Envelope rules:

- **Storage.** Saved envelopes live in a host file keyed by repo root, outside every sandbox-writable path (`~/.pi/agent/access.json` is the precedent). `~/.pi/agent` is therefore **not** writable from sandboxed subprocesses; rev 1 listed it as writable in `dev`, which would let an agent edit its own grants, extensions, and `auth.json`.
- **Scope.** Session grants reuse the broker's existing scopes (`run:<label>`, `herdr:<machine>:<target>`). A session is the natural task boundary, so `dev` grants last for the session rather than a TTL. TTL leases remain for `ops`.
- **Seeding.** Initial per-repo envelopes are generated from the 30-day history (repo × targets actually used) and reviewed once, so the gate is silent on day one.

---

## 5. Sandbox Requirements

### 5.1 Why the rev 1 sketch is rejected

Rev 1 sketched a Seatbelt profile of `(allow default)` plus read denies on seven credential paths and a write allowlist. Probing that exact profile under `sandbox-exec` on `baja`:

| Probe from inside the sandbox | Result |
| --- | --- |
| Read `~/.ssh/config`, `~/.pi/agent/auth.json`; write `~/` | Denied, as designed |
| SSH agent key through `SSH_AUTH_SOCK` | Reachable (no remote connection was attempted) |
| `gh auth token` (Keychain) | Token returned |
| `git credential-osxkeychain get` for `github.com` | Password returned |
| Provider keys and tokens in the environment | 5 variables inherited |
| `~/.config/gh/hosts.yml`, `~/.codex/auth.json`, `~/.claude.json`, `~/.docker/config.json`, `~/.npmrc`, `~/.zsh_history`, `~/.config/agent-broker/config.json` | Readable |
| Colima Docker socket (Colima mounts `$HOME` writable by default) | Reachable |
| Herdr control socket (`hc ls`) | Reachable |
| `launchctl print`, a local `osascript` | Work |
| `launchctl submit` (start a job outside the sandbox) | Denied, even though it succeeds unsandboxed. Rev 2 reported `launchctl` as an escape from the weaker `print` probe; that was wrong. |
| AppleEvents to another app, `open -a` | Not attempted under this profile |
| The `dcg` binary under `~/.local/share/mise` | Writable |
| `.git/hooks`, `.git/config` | Writable |

A denylist over an allow-default profile cannot keep up: credentials live in the Keychain, the agent socket, and the environment as well as in files, and the Docker and Herdr sockets reach daemons that run commands outside the sandbox. Rev 1's "credential-less network" (old Decision D, L1) did not hold.

### 5.2 Requirements

1. **Outcome, not mechanism:** nothing under `$HOME` is readable except the workspace, `~/dev/me`, `~/.dotfiles`, and toolchain homes; nothing is writable except the profile's roots; Mach services and Unix sockets are unreachable unless the profile names them. The probe (5.1, 5.3) is the definition. A runtime may implement reads as allow, broad deny, then re-allow, as long as the probe passes.
2. **Toolchains are read-only.** `~/.local/share/mise`, shims, and anything on `PATH` must not be writable; otherwise the next unsandboxed process (including `dcg` itself) runs agent-written code. Only package download caches are writable.
3. **Git internals.** In a worktree, allow writes to `objects`, the worktree's own `worktrees/<name>` directory, its branch ref, and logs. `hooks` and `config` are read-only.
4. **Credential channels are per profile**, as in section 4: SSH agent socket, Keychain services, Docker socket, `launchd` job submission, AppleEvents.
5. **Herdr control socket.** `hc run` asks an unsandboxed daemon to start a command, so the socket is either denied in `worker` or Herdr applies the caller's profile to anything it launches. The socket was reachable under the rev 1 sketch and denied under the 5.3 settings. Whether a whole-process `worker` can report status without it is a Phase 1 question.
6. **Environment scrub** before spawn: drop provider keys and tokens unless the profile or envelope names them.
7. **Other repos' `.env*` denied**, the active workspace's `.env` and `.env.local` allowed (worktree-local ports and scratch database URLs, per `ai/README.md`).
8. **Linux parity** with `bwrap`: `--unshare-all` plus selective network, `--die-with-parent`, `--new-session`, and bind mounts instead of `--ro-bind / /`.

### 5.3 Implementation

Use `@anthropic-ai/sandbox-runtime` (SRT). `pi-sandbox` generates its settings per profile and scrubs the environment; it does not carry its own Seatbelt or `bwrap` profile.

#### Evaluation (SRT 0.0.84, macOS, `baja`, shell-subprocess mode)

Settings used, run from `~/.dotfiles` as the workspace:

```json
{
  "network": { "allowedDomains": ["github.com", "api.github.com"], "deniedDomains": [] },
  "filesystem": {
    "denyRead": ["~"],
    "allowRead": [
      "~/.dotfiles", "~/dev/me", "~/.local/share/mise", "~/.local/state/mise", "~/.local/bin",
      "~/.zinit/plugins/mise", "~/.cache", "~/.bun", "~/.config/mise", "~/.config/git", "~/.gitconfig",
      "~/.rustup", "~/.cargo", "~/Library/Caches/mise"
    ],
    "allowWrite": ["~/.dotfiles", "/tmp", "/private/tmp", "/private/var/folders", "~/.cache", "~/Library/Caches/mise"],
    "denyWrite": ["~/.dotfiles/.git/hooks", "~/.dotfiles/.git/config"]
  }
}
```

| Probe from inside SRT | Result |
| --- | --- |
| Read `~/.ssh/config`, `~/.pi/agent/auth.json`; write `~/` | Denied |
| SSH agent key through `SSH_AUTH_SOCK` | 0 keys |
| `gh auth token`, `git credential-osxkeychain get`, `security find-generic-password` | Nothing returned |
| `~/.config/gh/hosts.yml`, `~/.codex/auth.json`, `~/.claude.json`, `~/.docker/config.json`, `~/.npmrc`, `~/.zsh_history`, `~/.config/agent-broker/config.json` | Denied |
| Colima Docker socket, Herdr control socket (`hc ls`) | Denied |
| `launchctl submit`, AppleEvent to Finder, `open -a` | Denied |
| `dcg` binary, `.git/hooks`, `.git/config` | Not writable |
| `example.com` (not allowlisted) / `api.github.com` (allowlisted) | Blocked / reachable |
| Workspace write, `mktemp`, `git status`, `git log`, `bun`, `rg`, `python3`, `dcg`, `mise exec -- node` | Work |
| Provider keys and tokens in the environment | 5 variables inherited |

The only failing row is the environment, which is requirement 6 and belongs to the launcher.

#### Why it passes, and what that depends on

From `src/sandbox/macos-sandbox-utils.ts`:

- **Base profile is `(deny default)`** with a named `mach-lookup` allowlist. `job-creation`, `lsopen`, and AppleEvents are denied unless `allowAppleEvents` is set.
- **Reads are allow, then deny, then re-allow.** The allowlist outcome comes from our `denyRead: ["~"]`, not from SRT's defaults. The README's example (`denyRead: ["~/.ssh"]`) would reproduce the 5.1 failures.
- **Keychain is blocked by the read deny, not by Mach.** SRT allows `com.apple.SecurityServer` and `com.apple.securityd.xpc`; the lookups returned nothing because `~/Library` was unreadable. Any future allow under `~/Library` must keep `~/Library/Keychains` denied, and the probe guards that.
- **Unix sockets are blocked only while network restriction is on.** Without it the profile emits `(allow network*)`, which reopens the SSH agent, Docker, and Herdr sockets. This drives Decision D.

#### Tuning found during the evaluation

- **The read allowlist must name every toolchain home.** Until `~/.rustup` and `~/.cargo` were readable and `~/Library/Caches/mise` writable, `mise exec` treated Rust as missing, tried to install it, and failed on the read-only toolchain. The generator needs a per-machine toolchain list and the probe needs a `mise exec` row.
- **`$TMPDIR`** (`/private/var/folders`) must be writable or `mktemp` fails.
- **Reads outside `$HOME` stay open** (system paths, mounted volumes). Add any volume that holds secrets to `denyRead`.

#### Not yet tested

- **Linux.** `bwrap` on `harambe`. Per the README it needs `bubblewrap` and `socat`, and Unix-socket blocking relies on seccomp.
- **Whole-process Pi.** Running Pi itself inside SRT needs the provider API domain, the session directory, and the broker endpoint. Allowing the Herdr socket for status would reopen `hc run` (requirement 5).
- **`dev` and SSH.** Plain `ssh` does not use SRT's SOCKS proxy, and `dev` runs about 46 SSH commands a day. The likely answer is to run `dev` with network restriction off: sockets and network are open, which section 4 already grants `dev`, while file and Mach confinement remain. Whether the settings format permits that is unverified.
- **Worktree Git layout.** `denyWrite` on `hooks` and `config` was tested on a primary checkout only (requirement 3).
- **Like-for-like escapes.** AppleEvents and `open -a` were attempted under SRT only, to avoid launching apps or permission dialogs from the allow-default profile.

Acceptance stays mechanical: both probe tables become one test, and every row except workspace access and tool usability must report denied in `worker`.

---

## 6. Design Decisions

### Decision A: where the sandbox applies

| Option | Use | Caveat |
| --- | --- | --- |
| **Whole-process** | `worker` | Pi, extensions, MCP servers, and file tools are all inside. Needs allows for the session directory and the broker endpoint, and one provider credential (see open decisions). |
| **Shell-tool boundary** | `dev`, `ops` | Pi, extensions, MCP servers (including the browser), `subagent`, and web tools stay outside. This is accident containment, not a boundary against threat B. `read`/`edit`/`write` need a matching path check in `dcg-guard.ts`: deny sensitive paths, deny writes outside workspace + temp. |

### Decision B: envelopes and structured boundary facts

`splitSimpleCommand` in `~/dev/me/agent/src/herdr/approval-rules.ts` rejects pipes, redirects, newlines, and env assignments, so multi-line commands such as `ssh pdq 'sh -eu' <<'REMOTE'` can never match a rule. Keep it unchanged for generic prefix rules and add parsed boundary facts to `ApprovalContext`:

```ts
boundary?: {
  kind: "ssh" | "git_push" | "gh_mutate" | "docker" | "sensitive_path";
  target: string;        // "harambe", "origin/main", "pr-merge"
  irreversible: boolean; // force, remote ref deletion, repo delete/rename/archive
};
```

- The guard matches `kind + target` against the envelope locally, so the 63 crossings a day need no broker round trip.
- Only an operator action creates a grant: answering a prompt, `/grant`, or editing the saved envelope. Existing broker guards (rate limit, redaction, expiry, `autopilot_audit`) still apply.
- Classification is command inspection, which section 2 accepts for threat A only. `worker` does not rely on it; it has no credentials.
- Prefer enforcing irreversibility at the remote: repository rulesets that block force-pushes and deletions on `main` and tags make that row a server-side rejection instead of a prompt.

### Decision C: worktree `.env.local`

Allow `<workspace>/.env` and `<workspace>/.env.local`. Deny secret stores and other repos' `.env*` (requirement 7).

### Decision D: network and credentials for `worker`

| Level | Policy | Tradeoff |
| --- | --- | --- |
| **L1 (rejected)** | Network open; no SSH agent, Keychain, `gh` token, or Docker socket; environment scrubbed | Not available with SRT: turning network restriction off also reopens every Unix socket (5.3). |
| **L2 (start here)** | Domain allowlist through SRT's proxy (registries, provider API, GitHub reads), no Unix sockets | Also closes exfiltration. Costs an allowlist per toolchain, maintained in the settings generator. |

Rev 2 started at L1 to avoid allowlist upkeep; the evaluation showed the allowlist is the price of socket blocking, so it comes first. A worker that needs GitHub reads gets a fine-grained read-only token injected by its launcher, never the keyring token (which carries `repo` and `workflow` scopes).

### Decision E: snapshots instead of destructive-Git prompts

Before a working-tree-discarding Git command, the guard records the tree, including untracked non-ignored files, as a commit under `refs/agent-snapshots/<session>/<n>` (temporary index + `commit-tree`; `git stash create` alone skips untracked files). For branch force-deletion it records the branch tip. The command then runs without a prompt, and the tool result names the snapshot ref.

- Replaces the `core.git:*` prompt class (~75 denials before `8e093e5` across `checkout-discard`, `checkout-ref-discard`, `stash-drop`, `reset-hard`).
- Ignored files are not covered; that is why `rm` → `trash` and the `clean -x` block remain.
- Snapshot refs are pruned by age.

### Decision F: retire Ring 1 rules that Ring 0 subsumes

In sandboxed profiles, writes outside the allowed roots fail in the kernel, so these stop earning their false positives:

| Rule family | Sandboxed profiles |
| --- | --- |
| `core.filesystem:redirect-truncate-*`, `truncate-zero-root-home`, `mv-sensitive-source-root-home`, `credential-file-write` | Retire. `redirect-truncate-dynamic-path` alone is 15 of the 52 post-fix denials. |
| `heredoc.*` unverified, `eval-dynamic`, `process-substitution`, `evaluation-deadline` | `warn`. Their purpose is catching hidden writes, which are now confined and snapshotted. |
| `core.git:*` working-tree discards | Snapshot, then allow (Decision E). |
| `rm` → `trash`, variable-derived deletions, unrecoverable Git | Keep. |

Unsandboxed `ops` keeps today's rules. Guidance that exists only to dodge retired rules can then leave the agent instructions.

### Decision G: prompt telemetry

Every prompt appends one JSON line: time, session, profile, source (`directory-access`, `dcg:<rule>`, `boundary:<kind>`), target, options offered, answer, answer latency, and channel (TUI, remote, autopilot).

- Makes every exit criterion below measurable.
- Any source with repeated prompts and a 100% approval rate, or a median answer time under a couple of seconds, is reviewed monthly: automate it, retire it, or justify it.

---

## 7. Open Decisions (operator)

1. **Host classification.** Which of `harambe`, `pdq`, `ps`, `sienna` belong in default `dev` envelopes, and which stay lease-only under `ops`?
2. **Remote rulesets.** Enable force-push and deletion protection on `main` and tags where the GitHub plan allows it.
3. **Provider credential in `worker`.** A whole-process sandbox makes Pi's provider credential readable by its tool subprocesses. Start with a dedicated spend-capped key; a host-side proxy that injects the key is the stricter follow-up.
4. **Docker.** Colima mounts `$HOME` writable, so any profile with the Docker socket can read the secret files Ring 0 denies. Narrow the mounts to the dev tree before relying on `dev`'s secret-file denial. Workers stay denied by default; if they need containers, accept that a container can still write to other checkouts.

---

## 8. Integration Map

| Component | Path | Role |
| --- | --- | --- |
| Sandbox wrapper | `.dotfiles/ai/.bin/pi-sandbox` *(new)* | Generates SRT settings from `WORKSPACE_ROOT` + `PROFILE` + the machine's toolchain homes, scrubs the environment, execs `srt` |
| Sandbox probe | `.dotfiles/ai/tests/` *(new)* | The 5.1 and 5.3 probe tables as one executable test |
| Agent launcher | `.dotfiles/ai/.bin/agent` | `--profile worker\|dev\|ops`, environment scrub |
| Supervised loops | `.dotfiles/ai/.agents/commands/backlog-supervise.md`, `.dotfiles/ai/noon/pr-agents.yaml` | Launch with `--profile worker` |
| Pi guard extension | `.dotfiles/ai/pi/extensions/dcg-guard.ts` | Snapshots, boundary classification, local envelope check, file-tool path check, prompt log |
| `dcg` policy | `.dotfiles/ai/dcg/config.toml` | Per-profile rule retirement |
| Broker bridge | `.dotfiles/ai/pi/extensions/question-broker.ts` | Forwards `boundary` facts with prompts |
| Broker policy engine | `~/dev/me/agent/src/herdr/approval-rules.ts`, `approval-grants.ts` | Boundary-scoped session grants and `ops` leases |

---

## 9. Phased Rollout

| Phase | Deliverables | Exit criteria |
| --- | --- | --- |
| **0. Measure** | Prompt log (Decision G). One-week baseline. | Prompts per day by source are known, including directory access. |
| **1. `worker` sandbox** | SRT settings generator, probe test, Linux and whole-process spikes (5.3), sandbox wired into `agent`, `backlog-supervise`, `noon`. | A worker completes implement + verify with 0 prompts, and every probe row except workspace writes reports denied. |
| **2. Recover, don't ask** | Snapshots (Decision E), rule retirement (Decision F) for `worker`. | `dcg`-sourced prompts in sandboxed sessions are 0; a discarded file is restored from a snapshot ref in a test. |
| **3. `dev` shell sandbox** | Sandbox `bash` / `herdr_job` subprocesses, SSH/network mode decision (5.3), file-tool path check, environment scrub, rule retirement for `dev`. | Directory-access and `dcg` prompts in `dev` fall below 1/day in the log. |
| **4. Envelope gate** | Boundary facts, seeded per-repo envelopes, irreversible-only prompts, remote rulesets, `ops` leases. | Boundary prompts are under 1/day median for a week, and every irreversible crossing in that week either prompted or was rejected by the remote. |

Phases 1 and 2 are where unattended autonomy improves, and about 41% of commands already run in worktrees. Phase 4 comes last because it adds a gate over traffic that is silent today, and it is only safe to add once envelopes are seeded and prompts are measured.

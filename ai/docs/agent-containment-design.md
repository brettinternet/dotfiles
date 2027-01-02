# Agent Containment & Boundary Gating Design

Status: **Ready for implementation** (rev 6, 2026-12-28). Phase 0 has no open prerequisites; Phases 1 and 3 must satisfy requirements 3, 5, and 10 and the `dev` carve-outs in 5.3 before their exit criteria can pass.

Scope: Autonomous, low-friction safety controls for Pi (and sibling harnesses) across macOS (`baja`, `pdq`, `ps`) and Linux (`harambe`).

Rev 2 changes: adds a threat model, replaces target-level boundary prompts with task envelopes, replaces the allow-default Seatbelt sketch with deny-default requirements after probing it, adds snapshot-based recovery and prompt telemetry, and reorders the rollout.

Rev 3 changes: records the `@anthropic-ai/sandbox-runtime` evaluation (5.3), restates requirement 1 as an outcome, starts `worker` at a domain allowlist (Decision D), and corrects two rev 2 probe rows (`launchctl`, Herdr).

Rev 4 changes: resolves Herdr OSC status reporting, SRT 0.0.84 `credentials.envVars` masking, `.env*` carve-outs, `allowLocalBinding`, and `dev` SSH/network mechanics from source; adds concrete telemetry schema, snapshot guards, Git lockfile/snapshot paths, and Phase 3→4 rule-retirement sequencing.

Rev 5 changes: moves the reusable SRT runtime (`extensions/sandbox/` + `bin/pi-sandbox`) into `pi-extensions` (replacing removed `colima-sandbox`), keeping personal policy (`~/.config/pi-sandbox/config.json`, `dcg-guard.ts`, `agent --sandbox`, `dcg` configs) in `.dotfiles/ai/`.

Rev 6 changes: review of revs 4–5 against source and live runs. Adds the `dcg`-availability requirement (10), the `dev` library-mode evaluation with its SSH/Keychain/Herdr/Docker carve-outs, and Decision H (directory-access guard under the sandbox). Tightens requirement 3 (no `packed-refs`), records SRT's Linux pattern limits, corrects the credential-masking notes (needs `tlsTerminate`; Pi runs on Node; env keys only), fixes `DCG_CONFIG` semantics (replaces, does not layer), simplifies Decision E, and restores the `autopilot` telemetry channel.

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

Selected at launch via `ai/.bin/agent --sandbox worker|dev|ops` (using `--sandbox`, not `--profile`, to avoid confusion with `pi-profile` model profiles), `backlog-supervise`, or `noon`, propagated as `PI_SANDBOX_PROFILE`.

| | `worker` | `dev` (default) | `ops` (opt-in) |
| --- | --- | --- | --- |
| Callers | `backlog-supervise` workers and verifiers, `noon` PR review | Interactive `p` / `agent` sessions | Homelab deploys, `.dotfiles` system installs |
| Threats covered | A + B | A, secrets at rest | A |
| Sandbox scope | Whole Pi process | Shell subprocesses (`bash`, `herdr_job`) | Shell subprocesses, broad |
| Writes | `<worktree>`, temp, package caches | `<repo>` or `<worktree>`, temp, package caches | Broad or host-scoped |
| Secret files | Denied | Denied, except the non-secret SSH client files `ssh` needs (5.3) | Available |
| SSH agent, Keychain | Denied | Allowed (needed by the envelope); any login-keychain item a CLI can read is therefore readable | Allowed |
| Herdr control socket | Denied | Allowed: supervisors launch and steer workers through it. This is an accepted escape (`hc run`), consistent with `dev` covering threat A only | Allowed |
| Environment | Provider credential only | Provider keys and tokens scrubbed; envelope may re-admit named variables | Inherited |
| Docker socket, `launchd`, AppleEvents | Denied | Docker allowed (explicit socket-file allow); `launchd` and AppleEvents denied | Allowed |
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
3. **Git internals.** In a `worker` worktree, allow writes to `objects`, the worktree's own `worktrees/<name>` directory, exactly `refs/heads/<branch>` and `refs/heads/<branch>.lock`, `refs/agent-snapshots/` (Decision E), and `logs`. Everything else in the common directory is read-only, including `hooks`, `config`, `packed-refs`, and every other ref.
   - **Why `packed-refs` is excluded.** A packed `main` can be moved by rewriting `packed-refs`, and a moved local `main` is published by the next routine `git push origin main` (367 in 30 days, silent). Commits only write loose refs, so a worker does not need it. The cost is that workers cannot delete, rename, or pack refs: the supervisor does branch cleanup, and the launcher sets `gc.auto=0` so background `gc` does not fail noisily.
   - **A prefix pattern is too wide.** `refs/heads/<branch>*` also matches sibling branches that share the prefix (`bl-13` and `bl-137-…`).
   - **Linux cannot express this.** SRT's `allowWrite`/`denyWrite` take no patterns on Linux, and a lock file cannot be created without making `refs/heads/` writable. On `harambe` the ref rule is therefore not kernel-enforced: the supervisor records `main`'s SHA at launch and refuses to integrate if it moved (open decision 6).
4. **Credential channels are per profile**, as in section 4: SSH agent socket, Keychain services, Docker socket, `launchd` job submission, AppleEvents.
5. **Herdr control socket & broker interaction.** `hc run` and `herdr_job` ask an unsandboxed daemon to start a command, so the socket stays denied in `worker`. Verified in `pi-extensions/extensions/agent-state/index.ts`: `pi-agent-state` emits OSC 7501/7577 directly on stdout when `isTTY === true`, so **Herdr status and resume reporting work without the socket**. Because `question-broker.ts` (`hasLiveSupervisorParent`) falls back to `false` on socket errors, `worker` must also set `AGENT_BROKER_ENABLED=0` so it never escalates to the HTTP broker. In `dev`, `herdr_job action=start` runs via `herdr-core` (`pi-extensions/extensions/herdr-jobs/runner.ts`); because `herdr-jobs` and `sandbox` live together in `pi-extensions`, Phase 3 wraps `herdr_job` commands with the active sandbox cleanly in one repo (or lets `herdr-core` apply the caller's sandbox). `dev` shells keep the socket (section 4): `ai/.bin/agent` talks to herdr-core, and `backlog-supervise` runs `agent`, `hc read`, and `hc send` from `bash`. In the library-mode run the socket was denied until `~/.local/share/herdr-core` was readable and `~/.local/state/herdr-core` writable (5.3).
6. **Environment scrub** before spawn: drop provider keys and tokens unless the profile or envelope names them.
7. **Other repos' `.env*` denied**, the active workspace's `.env` and `.env.local` allowed (worktree-local ports and scratch database URLs, per `ai/README.md`). Verified in SRT 0.0.84 (`lateReadDenyFilters` in `macos-sandbox-utils.js`): glob denies under `~/dev/me` are re-emitted after `allowRead: ["~/dev/me"]` with explicit `allowRead` entries carved out automatically; deny both `~/dev/me/*/.env*` and `~/dev/me/*/.worktrees/*/.env*` so sibling worktrees are covered. On Linux, read-deny globs are expanded to the files that exist when the command is wrapped (SRT README), so a whole-process `worker` on `harambe` does not cover a `.env` created after it launched.
8. **Pi state isolation in whole-process `worker`.** Pi writes sessions, `models-store.json`, `crashes.json`, and caches under `~/.pi/agent/`. Do not make `~/.pi/agent/` writable. Point `worker` at a per-run `PI_CODING_AGENT_DIR` (read-only links to config and extensions) and set `PI_CODING_AGENT_SESSION_DIR` to the real `~/.pi/agent/sessions/<project>/`, the only writable Pi path, so worker sessions stay durable for resume and audit. Both variables are documented by Pi; confirm their interaction in the Phase 1 spike.
9. **Linux parity** with `bwrap`: `--unshare-all` plus selective network, `--die-with-parent`, `--new-session`, and bind mounts instead of `--ro-bind / /`.
10. **The guard must stay available inside the sandbox.** `dcg` fails closed when it cannot read its config: under `denyRead: ["~"]` it exited 3 for every command, including `ls`, and `dcg-guard.ts` turns any exit other than 0 or 1 into "guard unavailable", which blocks all `bash`. Verified fix: make `~/.config/dcg` readable (it links into `~/.dotfiles/ai/dcg/`), or set `DCG_CONFIG` to a readable file; verdicts then return 0 and 1 normally, and a read-only state directory did not break them. The probe gets a row asserting `dcg` returns 0 for `ls` inside every sandboxed profile.

### 5.3 Implementation

Use `@anthropic-ai/sandbox-runtime` (SRT) inside **`~/dev/me/pi-extensions`** (replacing the removed `colima-sandbox`), split cleanly between reusable mechanism and personal policy:

- **`pi-extensions`** holds `@anthropic-ai/sandbox-runtime` in `package.json` and ships `extensions/sandbox/` (`SandboxManager` `bash` wrapper, `read`/`edit`/`write` path guard, `/sandbox` status command with Tab completions, `herdr-jobs` sandbox hook) plus `bin/pi-sandbox` (whole-process `worker` wrapper + env scrub + `credentials.envVars` config + executable probe suite). Because `.dotfiles/ai/pi/extensions/` has no `package.json` or `node_modules`, keeping SRT in `pi-extensions` gives Phase 3 in-process `SandboxManager` with zero per-command `bunx` overhead while `.dotfiles` stays dependency-free.
- **`.dotfiles/ai/`** holds personal/machine policy (`ai/pi/sandbox.json` → `~/.config/pi-sandbox/config.json` with personal toolchain paths, `~/dev/me`, allowed domains), `ai/.bin/agent --sandbox worker|dev|ops` (which resolves `pi-sandbox` from `~/.local/bin/pi-sandbox`, linked by `make ai` to the installed `pi-extensions` package's `bin/pi-sandbox`), `dcg-guard.ts`, and `ai/dcg/sandboxed.toml`. `pi-sandbox` and `dcg-guard.ts` stay decoupled via `PI_SANDBOX_PROFILE` and `~/.config/pi-sandbox/config.json`.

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
- **Unix sockets are blocked only while network restriction is on.** Without it the profile emits `(allow network*)`, and a socket is then reachable whenever its path is readable and writable. In the library-mode run below the SSH agent socket (under `/var/run`) was reachable at once, while the Docker and Herdr sockets (under `$HOME`) stayed denied until their paths were allowed. This drives Decision D.

#### Tuning found during the evaluation

- **The read allowlist must name every toolchain home.** Until `~/.rustup` and `~/.cargo` were readable and `~/Library/Caches/mise` writable, `mise exec` treated Rust as missing, tried to install it, and failed on the read-only toolchain. The generator needs a per-machine toolchain list and the probe needs a `mise exec` row.
- **`$TMPDIR`** (`/private/var/folders`) must be writable or `mktemp` fails.
- **Reads outside `$HOME` stay open** (system paths, mounted volumes). Add any volume that holds secrets to `denyRead`.

#### Additional capabilities & constraints verified in SRT 0.0.84 source

- **Built-in env credential masking (`credentials.envVars`).** SRT 0.0.84 supports `{ name, mode: "mask", injectHosts: [...] }` and automatically injects `CA_TRUST_VARS` (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, etc.). Inside a whole-process `worker`, Pi and its subprocesses only see a per-session sentinel; the host proxy swaps sentinel → real token strictly on TLS egress to `injectHosts`. Constraints:
  - **It requires `network.tlsTerminate`** (the schema rejects masking without it), which the README labels experimental. Every model call then passes through SRT's TLS terminator, so streaming through it is a Phase 1 spike item.
  - **The process that must trust the CA is Pi, and Pi runs on Node** (`#!/usr/bin/env node`), which honors `NODE_EXTRA_CA_CERTS`. Bun, `uv`, and `cargo` only matter for registry traffic: list registries in `tlsTerminate.excludeDomains` so only the provider host is terminated and no package manager needs the CA.
  - **Only env API keys can be masked.** File masking degrades to `deny` on macOS. `auth.json` on `baja` holds an Anthropic API key plus OAuth logins for `openai` and `openai-codex`; the OAuth logins cannot be masked, so `worker` is limited to providers with an env key (open decision 5).
- **Loopback servers (`network.allowLocalBinding`).** Defaults to `false`. Workers running `hum`, local test HTTP servers, or `playwright-cli` need `allowLocalBinding: true` on macOS. Caveat from SRT's schema: on macOS `allowLocalBinding: true` also allows connecting to host localhost listeners (e.g. Chrome DevTools `:9222`); on Linux `bwrap` uses an isolated network namespace so loopback does not see host services.
- **`dev` and SSH (`network` required by CLI schema).** `SandboxRuntimeConfigSchema` requires `network.allowedDomains` in `srt --settings`, so the CLI always enables `needsNetworkRestriction`. Two concrete options for Phase 3 (`dev` shell-tool boundary):
  1. **Chosen — library mode in the Pi extension:** call `SandboxManager` directly with `allowedDomains` undefined, which skips the proxy and emits `(allow network*)` while retaining SRT's `(deny default)` Mach and filesystem confinement. Verified below. Wrap `bash` through `createBashTool`'s `spawnHook` (Pi's `examples/extensions/bash-spawn-hook.ts`), not by rewriting `tool_call` input, so `dcg-guard.ts` still evaluates the command the agent wrote. Pi 1.12.0 ships no `examples/extensions/sandbox/`; rev 4 cited one in error.
  2. **Alternative — `srt` CLI + proxy:** set `allowAllUnixSockets: true` + `allowLocalBinding: true` and route `ssh` via `ProxyCommand` through SRT's mux proxy (supports HTTP CONNECT and SOCKS5 on the same port).

#### Evaluation (`dev`, library mode, SRT 0.0.84, macOS, `baja`)

`SandboxManager.initialize` + `wrapWithSandbox` with no `network.allowedDomains`, run from `~/.dotfiles`. Relative to the `worker` settings above, `dev` needed these additions before its envelope worked:

| Purpose | `allowRead` | `allowWrite` |
| --- | --- | --- |
| `ssh` | `~/.ssh/config`, `~/.ssh/config.d`, `~/.ssh/defaults.d`, `~/.ssh/known_hosts`, `~/.ssh/id_ed25519.pub`, `~/.colima/ssh_config` (an `Include`) | none; `known_hosts` was left read-only, and recording a new host key was not tested |
| Git over HTTPS, `gh` | `~/Library/Keychains`, `~/.config/gh` | none |
| Docker | `~/.colima/default/docker.sock`, `~/.docker` | `~/.colima/default/docker.sock` |
| Herdr (`hc`, `agent`) | `~/.local/share/herdr-core` (the `hc` binary), `~/.local/state/herdr-core` | `~/.local/state/herdr-core` (not minimized; the socket alone was not enough) |

| Probe from inside library mode | Result |
| --- | --- |
| SSH agent keys; `ssh harambe true` | 1 key; succeeds |
| Read `~/.ssh/id_ed25519`, `~/.pi/agent/auth.json`; write `~/` | Denied |
| `git ls-remote` over SSH and over HTTPS | Work |
| `git credential-osxkeychain get`, `gh auth token` | Return a credential |
| Docker socket; `hc ls` (separate run) | Reachable once allowed as above; denied before |
| `launchctl submit` | Denied |
| `curl` to `api.github.com`, `registry.npmjs.org`, `api.anthropic.com` | Work |
| `curl https://example.com` | Fails certificate verification (exit 60) though it works unsandboxed; `enableWeakerNetworkIsolation: true` did not change it. Unresolved: some hosts need macOS trust evaluation that the profile blocks. |

Not run: an actual `git push`. Its ingredients (transport, credential helper, agent) are covered by the rows above; Phase 3 adds a push to a scratch branch as a probe row.

#### Remaining spikes for Phase 1 / Phase 3

- **Linux (`bwrap` on `harambe`).** Confirm `bubblewrap` and `socat` versions and run the probe table on `harambe`. Known limits from the README: write rules take no patterns and read-deny globs are fixed at wrap time (requirements 3 and 7).
- **Whole-process Pi in `worker`.** Verify Pi runs cleanly with isolated `PI_CODING_AGENT_DIR` + `PI_CODING_AGENT_SESSION_DIR` (req 8), `AGENT_BROKER_ENABLED=0` (req 5), `dcg` readable (req 10), and model streaming through `tlsTerminate` with a masked provider key.
- **Worktree Git layout.** Verify the exact-ref rule against a real `.worktrees/<name>` checkout and `$GIT_COMMON_DIR` (req 3): `git commit` and snapshot ref writes succeed, while moving `main`, writing `packed-refs`, and `git branch -D` fail.
- **Trust evaluation in `dev`.** Find which Mach service the failing `curl` case needs, or accept it and document the workaround.
- **`dcg` history.** Confirm whether `dcg` still records worker commands when its state directory is read-only; the verdicts were unaffected, the history write was not checked.
- **Like-for-like escapes.** AppleEvents and `open -a` were attempted under SRT only, to avoid launching apps or permission dialogs from the allow-default profile.

Acceptance stays mechanical: both probe tables become one test, and every row except workspace access and tool usability must report denied in `worker`.

---

## 6. Design Decisions

### Decision A: where the sandbox applies

| Option | Use | Caveat |
| --- | --- | --- |
| **Whole-process** | `worker` | Pi, extensions, MCP servers, and file tools are all inside. Needs the session directory writable (requirement 8), `dcg` readable (requirement 10), and one provider credential (see open decisions). The broker is disabled (requirement 5). |
| **Shell-tool boundary** | `dev`, `ops` | Pi, extensions, MCP servers (including the browser), `subagent`, and web tools stay outside. This is accident containment, not a boundary against threat B. `extensions/sandbox/` applies a matching path check to `read`/`edit`/`write`: deny sensitive paths, deny writes outside the write roots (Decision H). |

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
| **L1 (rejected)** | Network open; no SSH agent, Keychain, `gh` token, or Docker socket; environment scrubbed | Not available with SRT: turning network restriction off reopens Unix sockets outside the read-denied region (the SSH agent socket was reachable in the library-mode run) and removes the proxy that credential masking depends on (5.3). |
| **L2 (start here)** | Domain allowlist through SRT's proxy (registries, provider API, GitHub reads), no Unix sockets | Also closes exfiltration. Costs an allowlist per toolchain, maintained in the settings generator. |

Rev 2 started at L1 to avoid allowlist upkeep; the evaluation showed the allowlist is the price of socket blocking, so it comes first. A worker that needs GitHub reads gets a fine-grained read-only token injected by its launcher, never the keyring token (which carries `repo` and `workflow` scopes).

Provider reach follows from masking: a `worker` can use only providers whose key is an environment variable (Anthropic, OpenRouter, and similar). OAuth logins stored in `auth.json` are unavailable inside it.

### Decision E: snapshots instead of destructive-Git prompts

Before a destructive Git command, the guard records what the command can destroy as a commit under `refs/agent-snapshots/<sanitized-session>/<n>`, then lets it run without a prompt; the tool result names the snapshot ref. What is recorded depends on the command, not on its path arguments:

| Command | Can destroy | Snapshot |
| --- | --- | --- |
| `checkout -- …`, `restore`, `reset --hard` | Tracked changes, staged or not (including staged new files) | A temporary copy of the current index (`GIT_INDEX_FILE`) + `git add -u` + `git write-tree` + `git commit-tree`. Cost is proportional to modified tracked files; no cap needed. |
| `stash drop`, `stash clear` | The stash commits | A ref to each stash commit; no tree walk. |
| Branch force-delete | The branch tip | A ref to the tip. |
| `clean` | Untracked non-ignored files | As the first row, with `git add -A`. The size cap applies here only. |

- Replaces the `core.git:*` prompt class (~75 denials before `8e093e5` across `checkout-discard`, `checkout-ref-discard`, `stash-drop`, `reset-hard`).
- **No pathspec parsing.** Rev 4 snapshotted only the targeted paths, which makes recovery depend on parsing pathspecs correctly. `checkout`, `restore`, and `reset` do not remove untracked files, so a tracked-only snapshot is cheap and covers them. The one gap is an untracked file overwritten because the target tree contains the same path; the guard does not cover that case.
- **Size cap is a hard block, not a prompt.** If `git clean` would remove more untracked data than the cap (e.g. 50 MB), the guard blocks with guidance to `trash` the named paths. A prompt here would sit unanswered in a `worker` pane and breaks the zero-prompt target.
- Ignored files are not covered; that is why `rm` → `trash` and the `clean -x` block remain.
- Snapshot refs live outside `refs/heads/` and `refs/tags/` (so `git push` never pushes them) and are pruned by age (e.g. 14 days).

### Decision F: retire Ring 1 rules that Ring 0 subsumes

`dcg` has no built-in `--profile` flag, so `dcg-guard.ts` sets `DCG_CONFIG` when it spawns `dcg`, based on `PI_SANDBOX_PROFILE`: `~/.config/dcg/sandboxed.toml` for `worker` (from Phase 2) and `dev` (from Phase 3), and the default `~/.config/dcg/config.toml` for `ops`/unsandboxed.

- **`DCG_CONFIG` replaces the user config; it does not layer on it.** `dcg config` reports the user file as "skipped; an explicit config selection replaces the default user config". `sandboxed.toml` must therefore be a complete config (`[general]`, `[history]`, and every base `warn`), generated from `config.toml` plus a small delta so the two cannot drift. Drift fails noisy rather than unsafe (a missing `warn` is a denial), but noise in workers is the problem this document exists to remove.
- **One sandboxed file serves both profiles.** `heredoc.posix:pipeline-consumer` stays enforced in it until Phase 4. `requiresIncompleteAnalysisApproval` is code in `dcg-guard.ts`, not config: skip it for `worker`, keep it for `dev` until Phase 4.
- Both files are linked into `~/.config/dcg/`, which requirement 10 makes readable inside the sandbox.

In sandboxed profiles, writes outside the allowed roots fail in the kernel, so these stop earning their false positives:

| Rule family | Sandboxed profiles |
| --- | --- |
| `core.filesystem:redirect-truncate-*`, `truncate-zero-root-home`, `mv-sensitive-source-root-home`, `credential-file-write` | Retire in `sandboxed.toml`. `redirect-truncate-dynamic-path` alone is 15 of the 52 post-fix denials. |
| `heredoc.*` unverified, `eval-dynamic`, `process-substitution`, `evaluation-deadline` | `warn`. **Sequencing guard for `dev`:** because `dev` keeps `SSH_AUTH_SOCK`, Keychain, Docker, and Herdr, `heredoc.posix:pipeline-consumer` and `requiresIncompleteAnalysisApproval` stay active in `dev` until Phase 4's Ring 2 envelope gate ships. |
| `core.git:*` working-tree discards | Snapshot, then allow (Decision E). |
| `rm` → `trash`, variable-derived deletions, unrecoverable Git | Keep everywhere. |

Unsandboxed `ops` keeps `ai/dcg/config.toml`. Guidance that exists only to dodge retired rules can then leave `ai/AGENTS.md` once Phase 3/4 ships (and Phase 4 should add a 1-line note in `ai/AGENTS.md` to prefer literal `ssh <host>` calls over `for h in ...; do ssh "$h"` loops).

### Decision G: prompt telemetry

Every interactive prompt in `dcg-guard.ts` (directory access, `dcg` approval, and future Ring 2 boundary prompts) appends one JSON line to `~/.local/state/pi-dcg/prompts.jsonl` (directory `0700`, file `0600`):

```json
{
  "ts": "2026-12-28T17:42:10.123Z",
  "session_id": "01a2...",
  "profile": "dev",
  "cwd": "/Users/brett/dev/me/agent",
  "source": "directory-access | dcg:<rule_id> | boundary:<kind>",
  "target": "/Users/brett/dev/me/homelab",
  "options": ["Deny", "Allow once", "Allow for this session", "Allow permanently"],
  "answer": "Allow permanently",
  "latency_ms": 1420,
  "channel": "tui | remote | autopilot | cancelled"
}
```

- `autopilot` marks an answer resolved by a broker rule or grant rather than a person. The broker's answer must carry that fact (`approval-broker.ts`); until it does, such answers arrive as fast `remote` answers. Exclude `autopilot` from the latency review below, or it will flag rules that are working as intended.

- Omit raw command bodies (or store only a redacted summary / `rule_id` + `target`) so secrets never land in the log.
- Makes every exit criterion below measurable.
- Any source with repeated prompts and a 100% approval rate, or a median `latency_ms` under ~2,000 ms, is reviewed monthly: automate it, retire it, or justify it.

### Decision H: the directory-access guard under the sandbox

The directory-access guard was 70% of prompts (1.1). It prompts on `cd` outside the session root and on searches into sensitive directories, because without a sandbox the command string was the only place to stop either. Once Ring 0 exists, reads and writes separate:

| | `worker` | `dev` | `ops` (unsandboxed) |
| --- | --- | --- | --- |
| Reads outside the session root (`cd`, `rg`, `grep`) | No prompt; the kernel read allowlist decides | No prompt; the kernel read allowlist decides | Today's guard |
| Writes outside the workspace | Hard failure | Write roots are the workspace, `profiles.dev.allowWrite`, and session `/access` grants | Today's guard |

- **Session grants become write roots.** Session `/access` roots are added to `allowWrite`. Permanent ones (`~/.pi/agent/access.json`) only silence the unsandboxed guard, so a broad grant such as `~/dev` does not open every repo to writes; permanent write roots belong in `profiles.dev.allowWrite`. Library mode wraps each command separately, so a new grant applies to the next command.
- **The prompt moves to where the path is explicit.** `edit`/`write` to a path outside the write roots raises a `Once` / `This session` prompt, snapped to the Git root. A `bash` write outside the roots fails with `EPERM`, and the sandbox extension appends a hint naming `/access allow <root>`.
- **Sensitive roots** keep today's rule: never grantable permanently.

This is the change that makes Phase 3's exit criterion reachable; revs 2–5 named the criterion without changing the guard.

---

## 7. Open Decisions (operator)

1. **Host classification.** Which of `harambe`, `pdq`, `ps`, `sienna` belong in default `dev` envelopes, and which stay lease-only under `ops`?
2. **Remote rulesets.** Enable force-push and deletion protection on `main` and tags where the GitHub plan allows it.
3. **Provider credential in `worker`.** Use SRT 0.0.84's built-in `credentials.envVars` (`mode: "mask"`, `injectHosts`) so neither Pi nor its subprocesses ever see the real key, paired with a dedicated spend-capped key for defense-in-depth. This depends on the experimental `tlsTerminate` carrying Pi's model streaming (Phase 1 spike); if it does not, fall back to the spend-capped key unmasked.
4. **Docker.** Colima mounts `$HOME` writable, so any profile with the Docker socket can read the secret files Ring 0 denies. Narrow the mounts to the dev tree before relying on `dev`'s secret-file denial. Workers stay denied by default; if they need containers, accept that a container can still write to other checkouts.
5. **Worker models.** Masking covers env API keys only, so workers cannot use the OAuth-backed `openai` and `openai-codex` logins. Confirm every worker and verifier launcher resolves to an env-key provider, or accept those models as `dev`-only.
6. **Ref protection on Linux.** Requirement 3 is not kernel-enforceable on `harambe`. Accept the supervisor's base-SHA check there, or run Linux workers from separate clones instead of worktrees.

---

## 8. Integration Map

| Component | Path | Role |
| --- | --- | --- |
| Sandbox extension & CLI | `~/dev/me/pi-extensions/extensions/sandbox/`, `~/dev/me/pi-extensions/bin/pi-sandbox` *(new, replaces `colima-sandbox`)* | `@anthropic-ai/sandbox-runtime` dependency; in-process `SandboxManager` `bash` wrapper + `read`/`edit`/`write` guard + `/sandbox` status (`dev`/`ops`); whole-process `pi-sandbox` CLI launcher + env scrub + `credentials.envVars` (`worker`) |
| Herdr job sandbox hook | `~/dev/me/pi-extensions/extensions/herdr-jobs/runner.ts` | Wraps `herdr_job action=start` commands with the active sandbox in `dev` |
| Sandbox probe | `~/dev/me/pi-extensions/test/sandbox/` *(new)* | The 5.1 and 5.3 probe tables as one executable test (runs on macOS + Linux) |
| Personal sandbox config | `.dotfiles/ai/pi/sandbox.json` → `~/.config/pi-sandbox/config.json` *(new)* | Machine toolchain read roots, `~/dev/me`, `.env*` carve-outs, domain allowlists, masked credential names |
| Agent launcher & install | `.dotfiles/ai/.bin/agent`, `.dotfiles/ai.yaml` | `--sandbox worker\|dev\|ops`, links `~/.local/bin/pi-sandbox` → installed `pi-extensions/bin/pi-sandbox` and `~/.config/dcg/sandboxed.toml`, sets `PI_SANDBOX_PROFILE`, and for `worker` sets `AGENT_BROKER_ENABLED=0`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, and `gc.auto=0`; scrubs env |
| Supervised loops | `.dotfiles/ai/.agents/commands/backlog-supervise.md`, `.dotfiles/ai/noon/pr-agents.yaml` | Launch with `--sandbox worker` |
| Pi guard extension | `.dotfiles/ai/pi/extensions/dcg-guard.ts` | Prompt telemetry (`prompts.jsonl`), snapshots, `DCG_CONFIG` selection, directory-access guard per profile (Decision H), boundary classification, local envelope check |
| `dcg` policy | `.dotfiles/ai/dcg/config.toml`, `.dotfiles/ai/dcg/sandboxed.toml` *(new, generated from `config.toml` + delta)* | Unsandboxed (`ops`) vs sandboxed (`worker`/`dev`) rule sets; each is a complete config |
| Broker bridge | `.dotfiles/ai/pi/extensions/question-broker.ts` | Forwards `boundary` facts with prompts |
| Broker policy engine | `~/dev/me/agent/src/herdr/approval-rules.ts`, `approval-grants.ts` | Boundary-scoped session grants and `ops` leases |

---

## 9. Phased Rollout

| Phase | Deliverables | Exit criteria |
| --- | --- | --- |
| **0. Measure** | Append-only prompt telemetry (`~/.local/state/pi-dcg/prompts.jsonl`, Decision G) for directory-access and `dcg` prompts in `dcg-guard.ts`, plus a tiny summary command/script. One-week baseline. | Prompts per day by `source`, approval rate, and median `latency_ms` are measured, including directory access. |
| **1. `worker` sandbox** | `pi-extensions/bin/pi-sandbox` + `extensions/sandbox/` settings builder (SRT + `credentials.envVars` masking over `tlsTerminate` with registries excluded + `.env*` carve-outs + isolated `PI_CODING_AGENT_DIR` with a durable `PI_CODING_AGENT_SESSION_DIR` + `AGENT_BROKER_ENABLED=0` + readable `~/.config/dcg` + exact-ref Git rule), personal config in `.dotfiles/ai/pi/sandbox.json` → `~/.config/pi-sandbox/config.json`, executable probe test (`5.1` + `5.3` + worktree Git layout + `mise exec` + `dcg` availability), Linux `harambe` verification, `~/.local/bin/pi-sandbox` link in `ai.yaml`, wired into `agent --sandbox worker`, `backlog-supervise`, `noon`. | A worker completes implement + verify with 0 prompts, OSC status works in Herdr without the socket, `dcg` returns verdicts inside the sandbox, a worker cannot move `main` (macOS), and every probe row except workspace access and tool usability reports denied. |
| **2. Recover, don't ask** | Git snapshots per command class (`refs/agent-snapshots/<session>/<n>`, Decision E) and a generated, complete `ai/dcg/sandboxed.toml` (Decision F) for `worker`. | `dcg`-sourced prompts in `worker` sessions are 0; a discarded tracked change, a staged new file, and a cleaned untracked file are each restored from a snapshot ref in an automated test; an oversized `git clean` is blocked with guidance. |
| **3. `dev` shell sandbox** | Enable `pi-extensions/extensions/sandbox/` (`SandboxManager` library mode for `bash` via `spawnHook`, the 5.3 `dev` carve-outs for SSH, Keychain, Docker, and Herdr, `read`/`edit`/`write` sensitive-path + write-root guard, `/sandbox` command), directory-access guard per Decision H with `/access` grants as write roots, wrap `herdr_job action=start` in `pi-extensions/extensions/herdr-jobs/`, env scrub, switch `dev` to `sandboxed.toml` (keeping `pipeline-consumer` + `requiresIncompleteAnalysisApproval` until Phase 4). | Directory-access and `dcg` prompts in `dev` fall below 1/day in `prompts.jsonl`; the `dev` probe table passes, including a push to a scratch branch; a supervisor launches and steers a worker from `bash`; `hum` + `mise` work without friction. |
| **4. Envelope gate** | Boundary classifier (`kind`, `target`, `irreversible`), seeded per-repo envelopes (from 30d history, outside sandbox-writable paths), irreversible-only prompts, retire `pipeline-consumer` and the incomplete-analysis check for `dev`, GitHub remote rulesets, `ops` TTL leases, `AGENTS.md` literal-host note. | Boundary prompts are under 1/day median for a week in `prompts.jsonl`, and every irreversible crossing either prompted or was rejected by the remote. |

Phases 1 and 2 are where unattended autonomy improves, and about 41% of commands already run in worktrees. Phase 4 comes last because it adds a gate over traffic that is silent today, and it is only safe to add once envelopes are seeded and prompts are measured.

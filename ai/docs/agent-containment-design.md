# Agent Containment & Boundary Gating Design

Status: **Draft for review**  
Scope: Autonomous, low-friction safety controls for Pi (and sibling harnesses) across macOS (`baja`, `pdq`, `ps`) and Linux (`harambe`).

## 1. Problem & Baseline

An audit of 30 days of Pi usage (~34,430 `dcg`-evaluated commands across 912 sessions) showed **~588+ interactive approval prompts** (~20/day average, spiking to ~40+/day in the final week) with only **12 denials** — a **~98% approval rate**:

| Prompt source (30d baseline) | Prompts | Share | Root cause |
| --- | ---: | ---: | --- |
| Directory-access guard (`dcg-guard.ts`) | 410 | 70% | Read-only `rg`/`grep` across `~/dev/me/*` (58%) + per-subdir fragmentation (`agent`, `agent/src`, `agent/docs`) |
| `dcg` unverified `heredoc.*` rules | ~106 | 18% | Static parser couldn't verify inline `python3`, `bun -e`, `VAR=x docker compose`, `tar \| ssh` |
| `dcg` `evaluation-deadline` (`analysis_incomplete`) | 44 | 7% | `interpreter_literal_recovery` budget exhausted on multi-line `python3`/`ssh` scripts |
| `dcg` `core.git:*` | ~29 | 5% | `git checkout -- bun.lock` in supervised worktrees (`receipt.session_id` mismatch) + `branch-dynamic-token` false positives |

Commit `8e093e5` resolved the immediate noise (read-only `rg`/`grep` scoped to sensitive directories, Git-root snapping + `Allow permanently`, `[policy.rules]` warnings for unverified heuristics, local `analysis_incomplete` auto-allow, and supervised worktree ownership).

**What remains structural:** command-string inspection (`dcg`) cannot serve as a primary autonomy boundary. Agents write compound shell/Python/Bun scripts whose syntax space is unbounded, so static guards either miss clever mutations or recreate alert fatigue.

---

## 2. Architecture: Three Concentric Rings

Shift the primary safety boundary from **parsing command strings** to **OS-enforced containment**, reserving human prompts strictly for **blast-radius crossings** off the local workspace.

```text
CURRENT (Syntax Inspection)
  Agent ──► [ parse shell/python/heredoc text ] ──► human prompt on anything unverified
                 └─ infinite syntax space -> parser misses -> rubber-stamping

TARGET (Containment + Boundary Gating)
  Agent ──► [ Ring 0: OS Sandbox ] ──► [ Ring 1: dcg seatbelt ] ──► [ Ring 2: Boundary Gate ]
              kernel enforces            catches local footguns       ONLY layer that pages you
              filesystem & secrets       (silent / auto-retry)        (remote, prod, git push, secrets)
```

```text
┌────────────────────────────────────────────────────────────────────────────────┐
│ RING 2: EXTERNAL BOUNDARY GATE  (human + agent autopilot broker)               │
│   Gates only irreversible or off-box crossings:                                │
│   • Remote hosts & deploys: ssh, scp, rsync, prod docker/compose               │
│   • Shared Git & external state: git push, gh pr merge/release, mutating APIs  │
│   • Secrets & host config: ~/.ssh, ~/.gnupg, ~/.config/sops, ~/.aws, /etc      │
│   Resolved by: Autopilot rules ──► /grant lease (TTL) ──► Desk TUI ⇄ Unharness │
│                                                                                │
│  ┌──────────────────────────────────────────────────────────────────────────┐  │
│  │ RING 1: LOCAL FOOTGUN SEATBELT  (dcg + dcg-guard — zero/minimal prompts) │  │
│  │   Prevents accidental damage inside the writable workspace:              │  │
│  │   • rm → trash; block variable-derived deletions & protected roots       │  │
│  │   • block git reset --hard / force-delete on primary checkout or main    │  │
│  │   • auto-exempt verified agent worktrees (.worktrees/* + receipt)        │  │
│  │                                                                          │  │
│  │  ┌────────────────────────────────────────────────────────────────────┐  │  │
│  │  │ RING 0: KERNEL SANDBOX  (macOS sandbox-exec / Linux bwrap)         │  │  │
│  │  │   Syntax-independent, unbypassable, zero prompts:                  │  │  │
│  │  │   • WRITE: <worktree>, /tmp, tool caches (~/.cache, ~/.go, ~/.bun) │  │  │
│  │  │   • READ:  ~/dev/me, ~/.dotfiles, system & mise toolchains         │  │  │
│  │  │   • DENY:  ~/.ssh, ~/.gnupg, ~/.aws, ~/.config/sops, ~/.kube,      │  │  │
│  │  │            ~/.pi/agent/auth.json, ~/.netrc, non-worktree .env*     │  │  │
│  │  └────────────────────────────────────────────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────────────┘
```

### End-to-End Request Flow

```text
  Pi tool call (bash / herdr_job)
         │
         ▼
  ┌──────────────────────────┐
  │ Ring 1: dcg-guard + dcg  │──► local footgun (rm, reset --hard on main) ──► HARD BLOCK
  └────────────┬─────────────┘                                                 (agent self-corrects)
               │ ok
               ▼
  ┌──────────────────────────┐
  │ Crosses Ring 2 boundary? │── NO ──► EXECUTES IN RING 0 SANDBOX (0 prompts)
  │ (ssh, git push, gh merge,│          Kernel guarantees writes stay in <worktree>+/tmp
  │  prod docker, secrets)   │          and secrets cannot be read.
  └────────────┬─────────────┘
               │ YES (attaches structured boundary facts: kind, target, repo, cwd)
               ▼
  ┌──────────────────────────┐
  │ agent Autopilot Broker   │── matches allow rule or active /grant lease ──► AUTO-ALLOW (audited)
  │ (question-broker.ts ──►  │── matches deny rule                         ──► AUTO-DENY  (audited)
  │  approval-rules.ts)      │── otherwise                                 ──► PROMPT (Desk ⇄ Mobile)
  └──────────────────────────┘                                                  • Allow once
                                                                                • Allow <target> 30m
                                                                                • Deny
```

---

## 3. Trust Profiles

Rather than one global policy, select a profile when launching an agent via `ai/.bin/agent`, `backlog-supervise`, or `noon`:

| Profile | Typical callers | Filesystem write | Secrets (`~/.ssh`, `sops`, `auth.json`) | Remote / External | Expected prompts |
| --- | --- | --- | --- | --- | --- |
| **`worker`** | `backlog-supervise` workers, verifiers, `noon` PR review / babysit | **Only** `<worktree>`, `/tmp`, language/build caches | **Kernel-denied** (unreadable) | Localhost + registries/read-only APIs; no SSH/push | **~0** (commits locally; supervisor or human pushes) |
| **`dev`** (default) | Interactive `p` / `agent` sessions | `<repo>` / `<worktree>`, `/tmp`, caches, `~/.pi/agent` | Kernel-denied inside shell subprocesses unless granted | Ring 2 gates `ssh`, `git push`, `gh pr merge`, prod | **1–2/day** (only genuine boundary crossings) |
| **`ops`** (opt-in) | Homelab deploys (`harambe`, `pdq`, `ps`, `sienna`), `.dotfiles` system installs | Broad (or host-scoped) | Available, gated by Ring 2 | Full, paired with time-boxed `/grant` host leases | **1 per ops window** (then silent for TTL) |

### Concrete Sandbox Sketches

**macOS Seatbelt (`sandbox-exec`) for `worker` / `dev` shell subprocesses:**

```scheme
(version 1)
(allow default)

;; Deny reading sensitive credential stores everywhere
(deny file-read*
  (subpath (param "HOME_SSH"))          ;; ~/.ssh
  (subpath (param "HOME_GNUPG"))        ;; ~/.gnupg
  (subpath (param "HOME_AWS"))          ;; ~/.aws
  (subpath (param "HOME_SOPS"))         ;; ~/.config/sops
  (subpath (param "HOME_KUBE"))         ;; ~/.kube
  (literal (param "HOME_NETRC"))        ;; ~/.netrc
  (literal (param "PI_AUTH_JSON")))     ;; ~/.pi/agent/auth.json

;; Default-deny writes, then allow only worktree + temp + build caches
(deny file-write*)
(allow file-write*
  (subpath (param "WORKSPACE_ROOT"))    ;; active repo or .worktrees/<branch>
  (subpath (param "GIT_COMMON_DIR"))    ;; .git (for worktree commits/refs only)
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
  (subpath (param "HOME_CACHE"))        ;; ~/.cache, ~/.bun, ~/.go, ~/.local/share/mise
  (literal "/dev/null")
  (literal "/dev/tty"))
```

*(Note: on `worker`, if you want to prevent a worktree agent from touching `.git/config` or main refs, restrict `GIT_COMMON_DIR` writes to `worktrees/<name>`, `objects`, `refs/heads/<branch>`, and `logs` — or keep Ring 1 `dcg` protecting `git-internals-write` and `main`.)*

**Linux (`bwrap` / `bubblewrap`) equivalent for `harambe`/servers:**

```sh
bwrap \
  --ro-bind / / \
  --dev /dev --proc /proc \
  --tmpfs /tmp \
  --bind "$WORKSPACE_ROOT" "$WORKSPACE_ROOT" \
  --bind "$HOME/.cache" "$HOME/.cache" \
  --tmpfs "$HOME/.ssh" \
  --tmpfs "$HOME/.gnupg" \
  --tmpfs "$HOME/.config/sops" \
  --tmpfs "$HOME/.aws" \
  -- "$@"
```

---

## 4. Key Design Decisions to Review

### Decision A: Where to apply the OS sandbox

| Option | How it works | Pros | Cons |
| --- | --- | --- | --- |
| **1. Shell-tool boundary** (recommended for `dev`) | Pi runs normally on the host (keeps auth, session logs, MCP, broker HTTP intact). Only `bash` / `herdr_job` commands run wrapped in `pi-sandbox`. | Zero breakage to Pi auth, session persistence, `herdr-core` socket, MCP servers, or `read`/`edit`/`write` (which Pi can scope directly). Easy to toggle per-command when escalating to `ops`. | `read`/`edit`/`write` tools need a parallel path check (small extension check in `dcg-guard.ts` for `read`/`edit`/`write` on sensitive paths and outside-workspace writes). |
| **2. Whole-process sandbox** (best for `worker`) | `ai/.bin/agent --profile worker` launches the entire Pi process inside Seatbelt/`bwrap`. | Even Pi extensions, MCP tools, or `read`/`edit`/`write` cannot escape the kernel boundary. | Needs explicit allow rules for `~/.pi/agent/sessions`, `auth.json` (or token passed via env/proxy), and `herdr-core` socket. |

**Recommendation:** Use **Option 1** for interactive `dev` sessions (plus a ~15-line `tool_call` guard in `dcg-guard.ts` denying `read`/`edit`/`write` on sensitive paths and `edit`/`write` outside workspace + `/tmp`), and **Option 2** (or Option 1 + strict Pi tool scope) for unattended `worker` panes spawned by `backlog-supervise` and `noon`.

### Decision B: Boundary-aware Autopilot Rules & Time-Boxed Grants

Today's `~/dev/me/agent/src/herdr/approval-rules.ts` (`splitSimpleCommand`) intentionally rejects pipes, redirects, newlines, and env assignments. That's great for generic `command_prefix` rules, but it means multi-line commands like `ssh pdq 'sh -eu' <<'REMOTE'` or `tar ... | ssh pdq ...` can never match a rule or `/grant`.

**Proposal:** Extend `ApprovalContext` in `ai/pi/extensions/question-broker.ts` and `~/dev/me/agent/src/herdr/approval-rules.ts` with optional parsed boundary facts:

```ts
export interface ApprovalContext {
  kind: "command";
  command: string;
  cwd: string;
  rule_id?: string;
  boundary?: {
    kind: "ssh" | "git_push" | "gh_mutate" | "docker" | "sensitive_path";
    target: string; // e.g. "pdq", "harambe", "origin/feat-foo", "~/.ssh"
  };
  allow_option: string;
  grant_option?: string; // e.g. "Allow ssh:pdq for 30m"
  deny_option: string;
}
```

- **Why this stays safe:** `splitSimpleCommand` remains untouched for arbitrary commands. Only an explicit, operator-issued `/grant` (or clicking `Allow ssh:pdq for 30m` on the prompt) can match `boundary.kind + boundary.target`, and it still obeys `agent`'s existing guards (rate limit, secret redaction, sensitive-path blocks, expiry, full `autopilot_audit` trail).
- **UX win:** A 12-command homelab rollout on `pdq` drops from 12 prompts to **1 deliberate lease**.

### Decision C: Worktree `.env.local` vs Secret Isolation

Per `ai/README.md`, worktrees generate isolated `.env.local` files via `.config/wt.toml` (for local `hum` ports and scratch Postgres DBs).
- **Allow** reading `<worktree>/.env.local` and `<worktree>/.env` inside the active workspace (they hold local dev ports/DB URLs, not prod credentials).
- **Deny** reading `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/sops`, `~/.kube`, `~/.netrc`, `~/.pi/agent/auth.json`, and `.env*` files belonging to *other* repos.

### Decision D: Network policy for `worker`

| Level | Policy | Tradeoff |
| --- | --- | --- |
| **L1 (pragmatic start)** | Network allowed, but `~/.ssh`, `~/.aws`, `~/.config/sops`, and `gh` auth tokens hidden from worker | Prevents remote host/cloud/GitHub mutation without breaking `bun install`, `go test`, `uv`, or `playwright-cli` against localhost. |
| **L2 (strict unattended)** | Loopback-only network inside Seatbelt/`bwrap`, pre-warmed caches | Zero exfiltration risk, but requires pre-fetching dependencies before launching a worker. |

**Recommendation:** Start with **L1** (credential-less network) — removing credentials from the sandbox already eliminates SSH, cloud, and GitHub write blast radius with near-zero workflow friction. Add **L2** as an opt-in `--offline` flag later if needed.

---

## 5. Integration Map (Existing Files)

| Component | Repo / Path | Role |
| --- | --- | --- |
| Sandbox wrapper | `.dotfiles/ai/.bin/pi-sandbox` *(new)* | Generates & execs macOS Seatbelt or Linux `bwrap` profile from `WORKSPACE_ROOT` + `PROFILE` |
| Agent launcher | `.dotfiles/ai/.bin/agent` | Adds `--profile worker\|dev\|ops` (propagated via `PI_SANDBOX_PROFILE`) |
| Supervised loops | `.dotfiles/ai/.agents/commands/backlog-supervise.md`, `.dotfiles/ai/noon/pr-agents.yaml` | Launches workers/reviewers with `--profile worker` |
| Pi guard extension | `.dotfiles/ai/pi/extensions/dcg-guard.ts` | Classifies Ring 2 boundaries, adds `Allow <target> 30m`, guards `read`/`edit`/`write` on sensitive paths & outside-workspace writes |
| Broker bridge | `.dotfiles/ai/pi/extensions/question-broker.ts`, `~/.config/agent-broker/config.json` | Enables `approval_context: true`, forwards structured `boundary` + `grant_option` |
| Broker policy engine | `~/dev/me/agent/src/herdr/approval-rules.ts`, `approval-grants.ts` | Evaluates boundary-scoped `/grant` leases with TTL, rate-limit, and `autopilot_audit` |

---

## 6. Phased Rollout

| Phase | Deliverables | Verification / Exit criteria |
| --- | --- | --- |
| **Phase A — Broker & Leases** | 1. Enable `"approval_context": true` in `~/.config/agent-broker/config.json` once `harambe` runs the updated broker.<br>2. Add starter `supervision.autopilot.rules` (safe read/test prefixes + explicit `deny` rules for prod force-push).<br>3. Add `boundary` metadata + `Allow <target> for 30m` option in `dcg-guard.ts` & `agent`. | A multi-command `ssh pdq` deploy triggers 1 prompt instead of 10+, and every auto-allow appears in `/autopilot log`. |
| **Phase B — `worker` OS Sandbox** | 1. Build `ai/.bin/pi-sandbox` (macOS `sandbox-exec` + Linux `bwrap`).<br>2. Wire `--profile worker` into `ai/.bin/agent`, `backlog-supervise`, and `noon`.<br>3. Run workers with Seatbelt denying `~/.ssh`/`sops`/`auth.json` and writes outside `<worktree>` + `/tmp` + caches. | A `backlog-supervise` worker completes an entire implement + verify cycle with **0 prompts**, and a test command trying to read `~/.ssh/id_*` or write outside the worktree fails with `EPERM`. |
| **Phase C — Interactive `dev` Sandbox** | 1. Wrap Pi `bash` / `herdr_job` subprocesses in `dev` sandbox by default.<br>2. Add lightweight `read`/`edit`/`write` sensitive-path + write-root check in `dcg-guard.ts`.<br>3. Provide `--profile ops` (or `/sandbox off` with confirmation) for explicit homelab/system work. | Interactive Pi sessions average ≤1–2 high-signal prompts/day, with OS-enforced workspace and credential isolation replacing regex path heuristics. |

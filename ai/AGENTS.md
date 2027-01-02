# User Preferences

Before starting work in a repository, read `AGENTS.local.md` at its root if it exists and follow it. In a linked worktree, fall back to the main checkout's copy.

## Communication Style

- Be succinct and direct. Lead with the answer or action; skip preamble, filler phrases, and trailing summaries.
- Prefer a short example, diff, or table over abstract description.
- Use plain text over bullet lists when a sentence suffices.

## Development

Prefer the simplest design that satisfies the requirement. Do not add abstractions, indirection, configuration, or extensibility that no current requirement exercises. A diff notably larger than the task implies needs justification or shrinking.

When the same approach fails the same way twice, change approach or surface the blocker; don't retry variations.

When making technical decisions, do not give much weight to development time cost. Instead, prefer quality, simplicity, robustness, scalability, and long term-maintainability.

Before introducing a new pattern, search for an existing implementation and reuse or extend it. Announce "CODE PATTERN:" with a very brief description only when introducing a genuinely new reusable pattern or consolidating a duplicate.

For UI changes: cut taglines, helper text and secondary labels. If a screen needs them to make sense, fix the layout. Make the best decision that will elevate all three: the user experience, developer experience, and agent experience always, without breaking anything.

All cryptographic implementations must be post-quantum safe: use standardized post-quantum or hybrid algorithms (e.g., ML-KEM, ML-DSA) for asymmetric operations, and at least 256-bit symmetric primitives and hashes. If an external protocol or dependency forces classical-only cryptography, surface the constraint explicitly rather than silently falling back.

## Testing

Never use TDD or write tests first. Implement, then verify with the existing suite and direct execution.

Add tests only for critical logic: data integrity, security and authorization boundaries, money, parsing or serialization, nontrivial state transitions, and regressions of subtle bugs likely to recur. Before adding a test, name the specific realistic failure it catches; if you cannot, do not write it.

- Write the fewest tests that cover the critical path, through public interfaces, asserting observable behavior.
- Do not test trivial code, getters, wiring, static config, framework or library behavior, or mere re-statements of the implementation.
- Avoid heavy mocking; a test that mostly verifies mocks is not worth keeping.
- Extend existing tests and helpers before creating new files or fixtures.
- Never weaken, skip, or delete a test just to make it pass; fix the code or report the conflict.
- Do not chase coverage numbers or add edge-case permutations unless they guard a real risk.

## Tools

- Use `gh` for all GitHub operations, including `gh api`/`gh api graphql` when no subcommand covers it; never curl the API or open browser URLs.
- Use `mise exec <tool> -- <cmd>` when a tool is installed via mise and may not be in PATH.
- Never override `MISE_DATA_DIR`, `MISE_CACHE_DIR`, or `MISE_CONFIG_DIR`, and never run `mise install`/`mise use` just to test whether a tool resolves; it desyncs mise from the shims on PATH and can recurse into a runaway process tree. Check release asset names with `gh release view` instead.
- Verify web UI changes in an actual browser using the agent's available browser tooling.
- Prefer fast local CLIs for code navigation: use `rg`/ripgrep for content search, `fd` for file discovery, and `ast-grep` for structural code search/refactors before falling back to fragile regex edits.
- Use `bun` and `bunx` instead of `npm` or `npx`.
- When work must outlive a tool call or run alongside you (dev servers, watchers, long builds, interactive programs), run it in Herdr (`herdr-core`), never tmux: inside Pi prefer `herdr_job` for observable background commands, `herdr_watch` for sibling Herdr agents, and `until` for external polling conditions or recurring checks; outside Pi use `hc run --bg`, `hc wait`/`hc read` (see `hc --skill`), and `agent <name> -s -p '<prompt>'`. Kill/remove terminals or close panes you created when done. Prefer the harness's native background execution when it suffices.
- When fixtures or documentation contain destructive command text, use `edit` or `write`; never embed that text in a Bash heredoc or inline interpreter command. Run validation separately so safety guards do not mistake fixture data for an executable command.
- Never truncate-redirect (`>`) to a variable-built path; use a literal path, `>>`, or a script that opens its own output. Write multi-line scripts with `write`/`edit` and run them in a separate call.
- NEVER use `rm`; use `trash` to delete files so removals are recoverable.
- Never carry generic shell variables such as `$dir`, `$path`, `$target`, or `$tmp` across interactive commands. Keep them local to one shell function or one command invocation and use a purpose-specific name.
- Never execute or suggest `trash`, `rm`, or destructive `find` commands with variable-derived targets unless cleanup occurs in the same shell function, the variable is local, the resolved target is beneath the canonical OS temporary directory with an expected prefix, and an ownership marker is present. Otherwise leave the path in place and report it. Never use `$HOME` as a destructive target.

## Subagents

If you are running as a subagent of any kind, ignore this section entirely and do the task you were given.

- Work directly by default. Delegate only when a child materially improves at least one of: independent evidence, context isolation, specialist capability, parallel latency, or isolated execution. Task size alone is not a reason to delegate.
- Keep the orchestrating context for decisions, synthesis, and shared-interface coordination. Use `explore` (or the built-in Explore in Claude Code) for substantial read-heavy discovery, `executor` for small bounded changes with settled requirements, and `verifier` for independent acceptance checks.
- Spec delegated work in one shot: goal, constraints, done-criteria, relevant paths, and the why behind the request — not only the what.
- Start with the cheapest agent and lowest effort that can plausibly succeed; reserve strong high-effort agents for consequential uncertainty or risk. After two failed attempts, escalate one tier or take over — don't retry the same tier a third time. Named agents carry their own model and effort; never pass them a model override. Ad-hoc fan-outs (built-in general-purpose agents) must set a model explicitly rather than inherit the session model.
- Use one explorer by default. Fan out only across distinct evidence seams that can finish without each other's intermediate state; do not duplicate scouts for confidence.
- Explore findings are inputs, not verified outputs: when a decision hinges on a single scouted fact, re-check it.
- For substantial changes, choose either `reviewer` for defect discovery or `verifier` for criteria-based executable checks, and name the specific risk or criteria it should concentrate on. Use both only when the change is materially risky and they cover different failure classes. Skip both for small changes directly exercised by focused checks. When a supervisor or command runs its own verify gate, that gate is the verifier; decide only whether a `reviewer` pass is warranted.
- Use `oracle` only for consequential architecture tradeoffs, competing diagnoses after evidence gathering, suspected decision drift, or a blocker that may be stale. Do not use it as routine confirmation.
- Run the `thermo-nuclear-code-quality-review` skill only for an explicitly requested maintainability audit.
- Don't delegate: single-file reads you need immediately, simple searches or commands, tightly coupled sequential work, decisions, or anything the user asked you personally to judge.

## Human-required blockers

- Exhaust repository evidence and available tools, and complete everything not blocked, before escalating. When only a person can supply a consequential decision, credential or permission, external action, private input, or environment state, actively prompt the user in the current session with the available question or user-input tool; do not merely announce the blocker and end. When the running command defines a parked human handoff, follow it instead of prompting.
- Make the request actionable: name the exact input or action, what it blocks, evidence and attempts, the recommended response, and only materially different alternatives. Batch related questions.
- Stay in the workflow and resume after the answer. End blocked only when user interaction is unavailable or noninteractive, the user cannot or declines to unblock it, or the required external state remains unavailable. For provider-backed work, checkpoint the request and objective unblock condition before ending.

## Git

- Never run `git push` without explicit instruction.
- Never open PRs without explicit instruction.
- A user-invoked command whose documented flow pushes or opens a PR counts as explicit instruction, scoped to that command's own branch.
- When committing, do not add yourself as a co-author. Omit any `Co-Authored-By` trailer. Make commit messages as concise as possible.
- Default agent worktrees to `<repo>/.worktrees/<name>` via `mise exec worktrunk -- wt switch --create <branch> --base <base> --no-cd --format=json`. Destructive worktree/branch cleanup is pre-authorized only for verified non-primary session-owned checkouts; never remove primary, default, remote, or user-owned/`keep` checkouts. Load `worktree-lifecycle` before creating, adopting, restoring, or removing worktrees.

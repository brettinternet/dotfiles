# AGENTS.md

## Overview

Dotfiles managed with [dotbot](https://github.com/anishathalye/dotbot). Supports macOS (darwin), Linux servers, Thinkpad/Xorg, and VM guests.

Make sure `task ci` passes after each change. Keep working until all checks pass.

## Setup

Project setup uses go-task @Taskfile.dist.yaml to set up and develop the project. Task is local-development tooling only; portable install and update workflows belong in the Makefile.

```sh
task init # Sets up dependencies, direnv and git hooks
```

## Install

Make is used to install the dotfiles since it's available on all target machines.

```sh
# Full install (base group by default)
./install

# Platform-specific
make darwin    # macOS: base + darwin groups
make server    # Linux server: base group
make thinkpad  # Thinkpad: base + x11 + thinkpad groups
```

## Lint & Verification

```sh
task ci      # full local verification (tests, linters, secret scan)
task check   # tests and lint checks on tracked files
```

## Testing

- Test architecture, generated results, state transitions, safety boundaries, and other moving behavior.
- Do not test mere configuration values or mirror static config in assertions. Validate generated config structurally or through its consumers instead.
- Prefer a small number of high-value behavioral tests over exhaustive permutations of fixed settings.

## Structure

- `base.yaml` / `darwin.yaml` / `thinkpad.yaml` / etc. — dotbot config files per group; define symlinks, directories to create, and shell commands to run
- `base/` / `darwin/` / `thinkpad/` / etc. — actual dotfiles for each group
- `install` — dotbot entrypoint; reads `DOTFILE_GROUPS` env var (comma-separated) to select which yaml configs to apply
- `Makefile` — sets `DOTFILE_GROUPS` and calls `./install` for each platform target

## Tools

### GitHub

- Always use `gh` CLI for all GitHub operations. Never construct raw API calls.
- For PRs: `gh pr view`, `gh pr diff`, `gh pr comment`
- For issues: `gh issue list`, `gh issue view`
- Never open GitHub browser URLs; use CLI output only

## What NOT to do

- Don't run `git push` without explicit instruction
- Don't open PRs without explicit instruction
- Don't edit files outside the current task scope
- Never update the project root `README.md`; put documentation in subdirectory READMEs

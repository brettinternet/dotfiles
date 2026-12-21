---
description: Update outdated dependencies in verified, risk-ordered batches
argument-hint: '[patch|minor|major] [package...|path] [-- instructions]'
---

Update the outdated dependencies selected by `$ARGUMENTS`, one verified commit per batch. A level token caps the largest version jump taken, default `minor`; named packages or a path limit what is considered. Everything after a standalone `--` is guidance that cannot skip verification. Never push or open a PR.

## Survey

Require a clean working tree and a passing baseline: run the repository's checks first and stop if they already fail, since a later failure could not be attributed. Use an isolated worktree via `worktree-lifecycle` when it protects existing work.

Find every manifest and its ecosystem, including toolchain and CI action versions, and list outdated entries with each ecosystem's own tooling. Skip anything an automated updater such as Renovate or Dependabot already has an open PR for, and leave deliberate pins alone when a comment or config explains them.

## Batches

Order batches from least to most risk, and keep packages that must move together in one batch.

1. Security fixes for known advisories, whatever the level cap.
2. Patch and minor updates of development tooling.
3. Patch and minor updates of runtime dependencies.
4. Major updates, one package or tightly coupled family per batch, only when the cap allows.

Before a major update, or any update of a package on a security or data path, read its changelog or release notes for breaking changes and apply the required source migrations in the same batch. Update through the package manager so the lockfile stays consistent; never hand-edit a lockfile.

## Verify

After each batch run the checks, and directly exercise the behavior a major update touches. Commit a passing batch with the packages and version ranges in the message. When a batch fails, bisect it to the offending package, fix it only when the fix is small and unambiguous, and otherwise revert that package and carry on with the rest.

## Report

Print a table with one row per outdated dependency: package, from, to, level, and result (`updated`, `held` with the reason, or `skipped` with the reason). Held majors name the breaking change that blocks them. Then list the commits made.

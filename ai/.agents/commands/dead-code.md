---
description: Find provably unused code and delete it in verified commits
argument-hint: '[path...|pr-number|branch] [-- instructions]'
---

Find code in `$ARGUMENTS` that nothing uses, and delete what is provably dead. No target means the whole repository; paths limit the search; a PR number or branch limits it to what that change made obsolete, such as a shim whose last caller it removed. Everything after a standalone `--` is guidance that cannot lower the proof bar. Never push or open a PR.

## Candidates

Require a clean working tree and passing checks before starting. Use an isolated worktree via `worktree-lifecycle` when it protects existing work.

Collect candidates with the ecosystem's own analyzers where they exist, then by search: unreferenced files, exports, functions, and types; dependencies no source imports; feature flags fixed to one value; compatibility shims and fallbacks whose condition can no longer occur; configuration keys nothing reads; tests and fixtures that cover only removed code; commented-out code.

## Proof

A candidate is dead only when every way of reaching it is ruled out. Search the whole repository, not just the target, for the name and for the ways a static search misses it:

- dynamic lookup, reflection, string-built names, and registries
- entry points named in manifests, build config, CI, scripts, and documentation commands
- templates, generated code, and code read by other languages in the repository
- public API of a published package or a service other repositories call

Anything reachable from outside the repository, or whose use cannot be ruled out, is not proven: report it instead of deleting it. Recently added code with no caller yet may be work in progress; check its history and any open PR before treating it as dead.

## Delete

Delete proven candidates in coherent commits, one per feature or area rather than per symbol. Follow each deletion through: remove what it alone kept alive, including imports, helpers, tests, fixtures, configuration, dependencies, and documentation, and repeat until nothing new becomes unused. Run the checks after each commit and revert a deletion that breaks them unless the break is itself only a test of the deleted code.

## Report

Print a table with one row per candidate: what, where, evidence it is unused, and result (`deleted` or `needs decision` with what is unknown). Then give lines removed and the commits made.

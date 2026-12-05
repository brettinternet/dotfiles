#!/usr/bin/env python3
"""Save agent creation evidence in a linked worktree's own Git metadata."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path


def detect_agent_session() -> tuple[str, str | None] | None:
    if pi_session := os.environ.get("PI_SESSION_ID"):
        return ("pi", pi_session)
    if codex_thread := os.environ.get("CODEX_THREAD_ID"):
        return ("codex", codex_thread)
    if claude_session := os.environ.get("CLAUDE_SESSION_ID"):
        return ("claude", claude_session)
    if os.environ.get("CLAUDECODE") == "1":
        return ("claude", None)
    return None


def main(argv: list[str]) -> int:
    detected = detect_agent_session()
    if detected is None:
        return 0  # Human-created worktrees must not become agent-owned.
    harness, session_id = detected

    try:
        # Worktrunk passes context as template vars: hook_type worktree_path [branch].
        if len(argv) not in (2, 3):
            raise ValueError("usage: HOOK_TYPE WORKTREE_PATH [BRANCH]")
        hook_type, worktree_path, hook_branch = (*argv, None)[:3]
        if hook_type != "pre-start":
            raise ValueError("creation receipts require the pre-start hook")
        checkout = Path(worktree_path).resolve(strict=True)

        def git(*args: str) -> str:
            return subprocess.check_output(
                ["git", "-C", str(checkout), *args], text=True
            ).strip()

        git_dir = Path(git("rev-parse", "--absolute-git-dir"))
        common_dir = Path(
            git("rev-parse", "--path-format=absolute", "--git-common-dir")
        )
        if git_dir == common_dir or not (git_dir / "gitdir").is_file():
            raise ValueError("refusing to record a primary checkout")
        branch = git("branch", "--show-current") or None
        if branch != hook_branch:
            raise ValueError("hook branch does not match checkout")
        receipt = {
            "version": 1,
            "harness": harness,
            "checkout_path": str(checkout),
            "branch": branch,
            "creation_commit": git("rev-parse", "HEAD"),
            "session_id": session_id,
            "session_file": os.environ.get("PI_SESSION_FILE"),
            "loop_id": os.environ.get("PI_LOOP_RUN_ID"),
        }
        if agent_name := os.environ.get("AGENT_NAME"):
            receipt["agent_name"] = agent_name
        # Exclusive creation: a rerun must never transfer or replace ownership.
        # Git removes this metadata with the checkout, avoiding stale receipts
        # when another worktree later reuses the same path or branch.
        receipt_path = git_dir / "agent-creation.json"
        with receipt_path.open("x") as output:
            json.dump(receipt, output, indent=2)
            output.write("\n")
        print(f"Agent worktree receipt: {receipt_path}")
    except (
        OSError,
        subprocess.CalledProcessError,
        ValueError,
    ) as error:
        print(f"Could not record agent worktree: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

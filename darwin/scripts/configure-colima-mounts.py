#!/usr/bin/env python3
"""Scope Colima's default host mount from all of $HOME to ~/dev.

Ensures ~/.colima/_templates/default.yaml exists (generated via `colima template`
when Colima is installed) and replaces Colima's default `mounts: []` (which mounts
all of $HOME writable) with a ~/dev-only mount in both the default template and any
existing default profile config. Already-customized `mounts:` blocks are left alone.
"""
from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

DEFAULT_MOUNTS_RE = re.compile(r"^mounts:\s*\[\s*\]\s*$", re.MULTILINE)
SCOPED_MOUNTS = "mounts:\n  - location: ~/dev\n    writable: true"


def colima_home() -> Path:
    override = os.environ.get("COLIMA_HOME", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / ".colima"


def ensure_default_template(home: Path) -> Path | None:
    template = home / "_templates" / "default.yaml"
    if template.is_file():
        return template
    colima_bin = shutil.which("colima")
    if not colima_bin:
        return None
    env = {**os.environ, "COLIMA_HOME": str(home)}
    result = subprocess.run(
        [colima_bin, "template", "--editor", "/usr/bin/true"],
        env=env,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or f"exit {result.returncode}"
        print(f"Skipping Colima template generation: {detail}", file=sys.stderr)
        return None
    return template if template.is_file() else None


def scope_mounts_file(path: Path) -> bool:
    """Replace `mounts: []` with ~/dev-only mount atomically. Returns True if changed."""
    if not path.is_file() or path.is_symlink():
        return False
    original = path.read_text(encoding="utf-8")
    updated, count = DEFAULT_MOUNTS_RE.subn(SCOPED_MOUNTS, original, count=1)
    if count == 0 or updated == original:
        return False
    mode = path.stat().st_mode
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", dir=path.parent, prefix=f".{path.name}.", delete=False
    ) as handle:
        handle.write(updated)
        temporary = Path(handle.name)
    try:
        os.chmod(temporary, mode)
        temporary.replace(path)
    except BaseException:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass
        raise
    return True


def main() -> int:
    home = colima_home()
    template = ensure_default_template(home)
    if template is not None and scope_mounts_file(template):
        print(f"Scoped Colima default template mounts to ~/dev: {template}")

    default_profile = home / "default" / "colima.yaml"
    if default_profile.is_file() and scope_mounts_file(default_profile):
        print(
            f"Scoped Colima default profile mounts to ~/dev: {default_profile}\n"
            "Run 'colima restart' to apply the updated mount."
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

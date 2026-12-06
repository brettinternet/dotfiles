from __future__ import annotations

import glob
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VENDORED_PYYAML = ROOT / "dotbot" / "lib" / "pyyaml" / "lib"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if VENDORED_PYYAML.is_dir() and str(VENDORED_PYYAML) not in sys.path:
    sys.path.insert(0, str(VENDORED_PYYAML))

import uninstall  # noqa: E402
import yaml  # noqa: E402

DOTBOT_GROUPS = ["ai", "base", "darwin", "i3", "thinkpad", "x11"]


class DotbotSetupTests(unittest.TestCase):
    def test_available_groups_matches_only_dotbot_configs(self) -> None:
        self.assertEqual(DOTBOT_GROUPS, uninstall.available_groups(ROOT))

    def test_uninstall_removes_direct_and_glob_links_and_preserves_external_links(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / "repo"
            home = base / "home"
            outside = base / "outside"
            (repo / "grp" / ".bin" / "__pycache__").mkdir(parents=True)
            (home / ".bin").mkdir(parents=True)
            outside.mkdir()

            direct_src = repo / "grp" / ".rc"
            direct_src.write_text("rc\n", encoding="utf-8")
            glob_src = repo / "grp" / ".bin" / "tool"
            glob_src.write_text("#!/bin/sh\n", encoding="utf-8")
            excluded_src = repo / "grp" / ".bin" / "__pycache__" / "tool.pyc"
            excluded_src.write_bytes(b"pyc")
            external_src = outside / "other"
            external_src.write_text("other\n", encoding="utf-8")

            (repo / "grp.yaml").write_text(
                yaml.safe_dump(
                    [
                        {"defaults": {"link": {"create": True, "relink": True}}},
                        {
                            "link": {
                                "~/.rc": "grp/.rc",
                                "~/.external": "grp/.rc",
                                "~/.regular": "grp/.rc",
                                "~/.bin/": {
                                    "glob": True,
                                    "path": "grp/.bin/*",
                                    "exclude": ["grp/.bin/__pycache__"],
                                },
                            }
                        },
                    ]
                ),
                encoding="utf-8",
            )

            direct_link = home / ".rc"
            glob_link = home / ".bin" / "tool"
            excluded_link = home / ".bin" / "__pycache__"
            external_link = home / ".external"
            regular_file = home / ".regular"

            direct_link.symlink_to(direct_src)
            glob_link.symlink_to(glob_src)
            excluded_link.symlink_to(repo / "grp" / ".bin" / "__pycache__")
            external_link.symlink_to(external_src)
            regular_file.write_text("keep\n", encoding="utf-8")

            old_home = os.environ.get("HOME")
            os.environ["HOME"] = str(home)
            try:
                self.assertEqual(
                    0, uninstall.uninstall_groups(["grp"], repo_root=repo, dry_run=True)
                )
                self.assertTrue(direct_link.is_symlink())
                self.assertTrue(glob_link.is_symlink())

                self.assertEqual(
                    0,
                    uninstall.uninstall_groups(["grp"], repo_root=repo, dry_run=False),
                )
                self.assertFalse(direct_link.exists() or direct_link.is_symlink())
                self.assertFalse(glob_link.exists() or glob_link.is_symlink())
                self.assertTrue(excluded_link.is_symlink())
                self.assertTrue(external_link.is_symlink())
                self.assertTrue(regular_file.is_file())
                self.assertEqual(
                    1, uninstall.uninstall_groups(["nonexistent"], repo_root=repo)
                )
            finally:
                if old_home is None:
                    os.environ.pop("HOME", None)
                else:
                    os.environ["HOME"] = old_home

    def test_install_rejects_unknown_or_non_dotbot_group(self) -> None:
        for group in ("noon", "Taskfile.dist", "bogus"):
            with self.subTest(group=group):
                env = os.environ.copy()
                env["DOTFILE_GROUPS"] = group
                proc = subprocess.run(
                    [str(ROOT / "install"), "-n"],
                    cwd=ROOT,
                    env=env,
                    text=True,
                    capture_output=True,
                    check=False,
                )
                self.assertNotEqual(0, proc.returncode)
                self.assertIn("Unknown dotfile group", proc.stderr)

    def test_install_dry_run_does_not_create_envrc(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env = os.environ.copy()
            env["HOME"] = tmp
            env["DOTFILE_GROUPS"] = "base"
            proc = subprocess.run(
                [str(ROOT / "install"), "-n"],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(0, proc.returncode, proc.stdout + proc.stderr)
            self.assertFalse((Path(tmp) / ".envrc").exists())

    def test_dotbot_configs_have_valid_links_and_shellcheck_clean_hooks(self) -> None:
        shellcheck = shutil.which("shellcheck")
        for group in DOTBOT_GROUPS:
            cfg = ROOT / f"{group}.yaml"
            with cfg.open("r", encoding="utf-8") as stream:
                sections = yaml.safe_load(stream)
            self.assertIsInstance(sections, list, f"{cfg.name} must be a list")

            for section in sections:
                if not isinstance(section, dict):
                    continue
                if "link" in section:
                    for dest, spec in section["link"].items():
                        path = (
                            spec.get("path", "")
                            if isinstance(spec, dict)
                            else (spec or "")
                        )
                        is_glob = bool(isinstance(spec, dict) and spec.get("glob"))
                        if is_glob:
                            self.assertTrue(
                                glob.glob(str(ROOT / path)),
                                f"{cfg.name}: glob {path!r} for {dest} matched nothing",
                            )
                        elif path:
                            self.assertTrue(
                                (ROOT / path).exists(),
                                f"{cfg.name}: missing target {path!r} for {dest}",
                            )

                if shellcheck and "shell" in section:
                    for idx, item in enumerate(section["shell"]):
                        cmd = (
                            item["command"]
                            if isinstance(item, dict)
                            else (item[0] if isinstance(item, list) else item)
                        )
                        proc = subprocess.run(
                            [shellcheck, "-s", "sh", "-"],
                            input=cmd,
                            text=True,
                            capture_output=True,
                            check=False,
                        )
                        self.assertEqual(
                            0,
                            proc.returncode,
                            f"{cfg.name} shell[{idx}] failed shellcheck:\n{proc.stdout}",
                        )


if __name__ == "__main__":
    unittest.main()

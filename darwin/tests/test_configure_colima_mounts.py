from __future__ import annotations

import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "darwin/scripts/configure-colima-mounts.py"

SAMPLE_COLIMA_YAML = """\
# Colima config header
cpu: 6
memory: 8

# Configure volume mounts for the virtual machine.
# EXAMPLE
# mounts:
#   - location: ~/projects
#     writable: true
mounts: []

# Trailing comment
env: {}
"""


class ConfigureColimaMountsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.colima_home = self.root / "colima"
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()

    def tearDown(self) -> None:
        self.temp.cleanup()

    def run_script(self, *, with_fake_colima: bool = False) -> subprocess.CompletedProcess[str]:
        if with_fake_colima:
            fake = self.bin_dir / "colima"
            fake.write_text(
                "#!/bin/sh\n"
                'mkdir -p "$COLIMA_HOME/_templates"\n'
                'cat > "$COLIMA_HOME/_templates/default.yaml" <<\'YAML\'\n'
                f"{SAMPLE_COLIMA_YAML}"
                "YAML\n",
                encoding="utf-8",
            )
            fake.chmod(0o755)
        env = {
            **os.environ,
            "COLIMA_HOME": str(self.colima_home),
            "PATH": f"{self.bin_dir}:/bin:/usr/bin" if with_fake_colima else "/nonexistent",
        }
        return subprocess.run(
            [sys.executable, str(SCRIPT)],
            env=env,
            capture_output=True,
            text=True,
        )

    def test_generates_template_and_scopes_default_profile_preserving_settings(self) -> None:
        profile = self.colima_home / "default" / "colima.yaml"
        profile.parent.mkdir(parents=True)
        profile.write_text(SAMPLE_COLIMA_YAML, encoding="utf-8")
        profile.chmod(0o600)

        first = self.run_script(with_fake_colima=True)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertIn("colima restart", first.stdout)

        expected = "mounts:\n  - location: ~/dev\n    writable: true"
        template = self.colima_home / "_templates" / "default.yaml"
        self.assertTrue(template.is_file())
        self.assertIn(expected, template.read_text(encoding="utf-8"))
        self.assertNotIn("mounts: []", template.read_text(encoding="utf-8"))

        profile_text = profile.read_text(encoding="utf-8")
        self.assertIn(expected, profile_text)
        self.assertIn("cpu: 6", profile_text)
        self.assertIn("# Trailing comment", profile_text)
        self.assertEqual(stat.S_IMODE(profile.stat().st_mode), 0o600)

        # Idempotent on rerun
        second = self.run_script(with_fake_colima=True)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(second.stdout, "")

    def test_leaves_custom_mounts_and_null_mounts_untouched(self) -> None:
        custom = SAMPLE_COLIMA_YAML.replace(
            "mounts: []",
            "mounts:\n  - location: ~/custom\n    writable: false",
        )
        profile = self.colima_home / "default" / "colima.yaml"
        profile.parent.mkdir(parents=True)
        profile.write_text(custom, encoding="utf-8")

        result = self.run_script(with_fake_colima=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(profile.read_text(encoding="utf-8"), custom)
        self.assertEqual(result.stdout, "")

    def test_noops_cleanly_without_colima_or_existing_files(self) -> None:
        result = self.run_script(with_fake_colima=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()

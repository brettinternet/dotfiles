from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / "base"


class ShellPathTests(unittest.TestCase):
    def test_noninteractive_zsh_includes_personal_bin(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            home = Path(temporary)
            personal_bin = home / ".bin"
            local_bin = home / ".local/bin"
            mise_shims = home / ".local/share/mise/shims"
            for directory in (personal_bin, local_bin, mise_shims):
                directory.mkdir(parents=True)
            (home / ".zshenv").symlink_to(BASE / ".zshenv")

            for initial_path in ("/usr/bin:/bin", f"{mise_shims}:/usr/bin:/bin"):
                completed = subprocess.run(
                    ["zsh", "-c", 'printf "%s" "$PATH"'],
                    env={"HOME": str(home), "ZDOTDIR": str(home), "PATH": initial_path},
                    text=True,
                    capture_output=True,
                    check=False,
                )
                self.assertEqual(0, completed.returncode, completed.stderr)
                entries = completed.stdout.split(":")
                self.assertEqual(
                    entries[:3],
                    [str(personal_bin), str(local_bin), str(mise_shims)],
                )

    def test_darwin_login_zsh_promotes_personal_bins_ahead_of_system_path(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            home = Path(temporary)
            expected = [home / ".bin", home / ".local/bin", home / ".local/share/mise/shims"]
            for directory in expected:
                directory.mkdir(parents=True)
            (home / ".zshenv").symlink_to(BASE / ".zshenv")
            (home / ".zprofile").symlink_to(ROOT / "darwin/.zprofile")

            demoted_path = ":".join(["/usr/bin", "/bin", *map(str, expected)])
            completed = subprocess.run(
                ["zsh", "-lc", 'printf "%s" "$PATH"'],
                env={"HOME": str(home), "ZDOTDIR": str(home), "PATH": demoted_path},
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(0, completed.returncode, completed.stderr)
            entries = completed.stdout.split(":")
            self.assertEqual(entries[:3], [str(directory) for directory in expected])
            self.assertEqual(len([e for e in entries if e.startswith(str(home))]), 3)

    def test_profile_promotes_personal_bins_ahead_of_system_path(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            home = Path(temporary)
            personal_bin = home / ".bin"
            local_bin = home / ".local/bin"
            for directory in (personal_bin, local_bin):
                directory.mkdir(parents=True)

            # Simulate macOS /etc/zprofile path_helper demoting .zshenv entries behind /usr/bin.
            demoted_path = f"/usr/bin:/bin:{personal_bin}:{local_bin}"
            completed = subprocess.run(
                ["sh", "-c", f'. "{BASE / ".profile"}"; printf "%s" "$PATH"'],
                env={"HOME": str(home), "PATH": demoted_path},
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(0, completed.returncode, completed.stderr)
            entries = completed.stdout.split(":")
            self.assertLess(entries.index(str(personal_bin)), entries.index("/usr/bin"))
            self.assertLess(entries.index(str(local_bin)), entries.index("/usr/bin"))
            self.assertEqual(entries.count(str(personal_bin)), 1)
            self.assertEqual(entries.count(str(local_bin)), 1)


if __name__ == "__main__":
    unittest.main()

from __future__ import annotations

import datetime as dt
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "ai/.bin/pi-prompt-stats"


class PromptStatsTests(unittest.TestCase):
    def run_stats(self, *args: str) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            [str(SCRIPT), *args],
            capture_output=True,
            text=True,
            timeout=15,
            check=True,
        )
        return result

    def test_aggregates_by_source_excludes_autopilot_from_latency_and_flags_review_sources(self) -> None:
        now = dt.datetime.now(dt.timezone.utc)
        recent = (now - dt.timedelta(days=1)).isoformat().replace("+00:00", "Z")
        today = now.isoformat().replace("+00:00", "Z")
        old = (now - dt.timedelta(days=15)).isoformat().replace("+00:00", "Z")

        records = [
            # Old record outside default 7d window
            {
                "ts": old,
                "session_id": "s0",
                "profile": "dev",
                "cwd": "/repo",
                "source": "directory-access",
                "target": "/other",
                "options": ["Deny", "Allow once"],
                "answer": "Allow once",
                "latency_ms": 500,
                "channel": "tui",
            },
            # Two fast 100%-approved directory-access prompts (human)
            {
                "ts": recent,
                "session_id": "s1",
                "profile": "dev",
                "cwd": "/repo",
                "source": "directory-access",
                "target": "/other",
                "options": ["Deny", "Allow once", "Allow for this session", "Allow permanently"],
                "answer": "Allow permanently",
                "latency_ms": 1000,
                "channel": "tui",
            },
            {
                "ts": today,
                "session_id": "s1",
                "profile": "dev",
                "cwd": "/repo",
                "source": "directory-access",
                "target": "/third",
                "options": ["Deny", "Allow once", "Allow for this session", "Allow permanently"],
                "answer": "Allow once",
                "latency_ms": 1600,
                "channel": "remote",
            },
            # Autopilot fast answer must NOT pull down dcg human median latency
            {
                "ts": today,
                "session_id": "s2",
                "profile": "dev",
                "cwd": "/repo",
                "source": "dcg:core.git:force-push",
                "target": "git push",
                "options": ["Deny", "Allow once"],
                "answer": "Allow once",
                "latency_ms": 10,
                "channel": "autopilot",
            },
            {
                "ts": today,
                "session_id": "s2",
                "profile": "dev",
                "cwd": "/repo",
                "source": "dcg:core.git:force-push",
                "target": "git push",
                "options": ["Deny", "Allow once"],
                "answer": "Deny",
                "latency_ms": 4200,
                "channel": "tui",
            },
            # Different profile record (filtered when --profile dev is set)
            {
                "ts": today,
                "session_id": "s3",
                "profile": "ops",
                "cwd": "/repo",
                "source": "dcg:analysis_incomplete",
                "target": "ssh",
                "options": ["Deny", "Allow once"],
                "answer": None,
                "latency_ms": 300,
                "channel": "cancelled",
            },
        ]

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "prompts.jsonl"
            lines = [json.dumps(r) for r in records]
            lines.append("{not valid json")
            path.write_text("\n".join(lines) + "\n", encoding="utf-8")

            out = json.loads(self.run_stats("--file", str(path), "--days", "7", "--profile", "dev", "--json").stdout)
            self.assertEqual(out["total"], 4)
            self.assertEqual(out["active_days"], 2)
            self.assertEqual(out["skipped_lines"], 1)
            self.assertEqual(out["approved"], 3)
            self.assertAlmostEqual(out["approval_rate"], 0.75)
            # Human latencies in dev: [1000, 1600, 4200] -> median 1600 (autopilot 10ms excluded)
            self.assertEqual(out["median_latency_ms"], 1600)
            self.assertEqual(out["channels"], {"autopilot": 1, "remote": 1, "tui": 2})

            by_source = {row["source"]: row for row in out["sources"]}
            self.assertEqual(by_source["directory-access"]["count"], 2)
            self.assertAlmostEqual(by_source["directory-access"]["per_day"], round(2 / 7, 2))
            self.assertEqual(by_source["directory-access"]["median_latency_ms"], 1300)
            self.assertEqual(
                by_source["directory-access"]["review_flags"],
                ["100%-approved", "fast(<2000ms)"],
            )
            # dcg human latency is 4200ms (autopilot 10ms excluded), 50% approved -> no flags
            self.assertEqual(by_source["dcg:core.git:force-push"]["median_latency_ms"], 4200)
            self.assertEqual(by_source["dcg:core.git:force-push"]["review_flags"], [])

            # --all includes the 15-day-old record and ops cancelled record
            all_out = json.loads(self.run_stats("--file", str(path), "--all", "--json").stdout)
            self.assertEqual(all_out["total"], 6)

            # Text output renders a readable table
            table = self.run_stats("--file", str(path), "--days", "7").stdout
            self.assertIn("directory-access", table)
            self.assertIn("dcg:core.git:force-push", table)

    def test_handles_missing_file_cleanly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.jsonl"
            out = json.loads(self.run_stats("--file", str(missing), "--json").stdout)
            self.assertEqual(out["total"], 0)
            self.assertEqual(out["sources"], [])
            text = self.run_stats("--file", str(missing)).stdout
            self.assertIn("No prompts recorded", text)


if __name__ == "__main__":
    unittest.main()

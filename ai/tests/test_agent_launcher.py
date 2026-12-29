from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LAUNCHER = ROOT / "ai/.bin/agent"
PANE = ROOT / "base/.bin/pane"

CHILD = '''import json, os, sys
args = sys.argv[1:]
print(json.dumps({"args": args, "cwd": os.getcwd(),
                  "name": os.environ.get("AGENT_NAME"),
                  "value": os.environ.get("EXTRA")}))
sys.exit(int(os.environ.get("CHILD_EXIT", "0")))
'''


class FakeHerdrCoreServer:
    """Minimal AF_UNIX JSON-RPC 2.0 server exercising the real socket transport."""

    def __init__(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="hc-", dir="/tmp")
        self.socket_path = Path(self.tmp.name) / "core.sock"
        self.calls: list[tuple[str, dict]] = []
        self.terminals: dict[str, dict] = {}
        self.get_sequences: dict[str, list[dict]] = {}
        self.list_sequences: list[list[dict]] = []
        self.wait_response: dict = {"ended": True, "reason": "status", "status": "idle", "turn": 0, "children": []}
        self.send_response: dict = {"started": True, "status": "idle", "turn": 0}
        self.execute_argv: bool = False
        self._children: list[subprocess.Popen[bytes]] = []
        self.next_id = 1
        self._stop = threading.Event()
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._sock.bind(str(self.socket_path))
        self._sock.listen(16)
        self._sock.settimeout(0.05)
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        self._thread.join(timeout=2)
        self._sock.close()
        for child in self._children:
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=2)
        self.tmp.cleanup()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                buf = b""
                while b"\n" not in buf:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    buf += chunk
                if not buf:
                    continue
                req = json.loads(buf.split(b"\n", 1)[0].decode("utf-8"))
                reply = self._handle(req)
                conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))

    def _error(self, req_id: str, kind: str, message: str) -> dict:
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "data": {"kind": kind}, "message": message}}

    def _handle(self, req: dict) -> dict:
        req_id = req["id"]
        method = req["method"]
        params = req.get("params") or {}
        self.calls.append((method, params))
        if method == "terminal.list":
            if self.list_sequences:
                items = self.list_sequences.pop(0) if len(self.list_sequences) > 1 else self.list_sequences[0]
            else:
                items = [t for t in self.terminals.values() if params.get("all") or t.get("state") == "live"]
            return {"jsonrpc": "2.0", "id": req_id, "result": {"terminals": items, "hidden_finished": 0, "machines": []}}
        if method == "terminal.get":
            target = params["terminal"]
            if target in self.get_sequences and self.get_sequences[target]:
                seq = self.get_sequences[target]
                snap = seq.pop(0) if len(seq) > 1 else seq[0]
                if snap.get("error_kind"):
                    return self._error(req_id, snap["error_kind"], "simulated error")
                return {"jsonrpc": "2.0", "id": req_id, "result": snap}
            match = self.terminals.get(target) or next(
                (t for t in self.terminals.values() if t.get("name") == target and t.get("state") == "live"), None
            )
            if match is None:
                return self._error(req_id, "not_found", f"no terminal {target!r}")
            return {"jsonrpc": "2.0", "id": req_id, "result": match}
        if method == "terminal.run":
            addr = f"t{self.next_id}"
            self.next_id += 1
            term = {
                "address": addr,
                "name": params.get("name"),
                "argv": params.get("argv", []),
                "cwd": params.get("cwd", ""),
                "labels": dict(params.get("labels") or {}),
                "state": "live",
                "status": {"app": Path(params["argv"][0]).name, "state": "idle"},
                "turn": 0,
                "status_ms": 1000,
                "pid": 12345,
                "title": "",
            }
            self.terminals[addr] = term
            if self.execute_argv:
                self._children.append(subprocess.Popen(
                    params["argv"],
                    cwd=params.get("cwd") or None,
                    env={**os.environ, **(params.get("env") or {}), "HC_TERMINAL_ID": addr},
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                ))
            return {"jsonrpc": "2.0", "id": req_id, "result": term}
        if method == "terminal.wait":
            return {"jsonrpc": "2.0", "id": req_id, "result": {**self.wait_response, "terminal": params["terminal"]}}
        if method == "terminal.send":
            term = self.terminals.get(params["terminal"])
            if term is not None:
                term["status"] = {**(term.get("status") or {}), "state": "working"}
            return {"jsonrpc": "2.0", "id": req_id, "result": self.send_response}
        if method == "terminal.kill":
            term = self.terminals.get(params["terminal"])
            if term is None:
                return self._error(req_id, "not_found", "not found")
            term["state"] = "finished"
            term["exit_code"] = 0
            return {"jsonrpc": "2.0", "id": req_id, "result": term}
        if method == "terminal.rm":
            if params["terminal"] not in self.terminals:
                return self._error(req_id, "not_found", "not found")
            del self.terminals[params["terminal"]]
            return {"jsonrpc": "2.0", "id": req_id, "result": {}}
        return self._error(req_id, "unknown_method", method)


FAKE_HERDR_APP = '''import json, os, pathlib, sys
args = sys.argv[1:]
with open(os.environ["APP_CALLS"], "a") as log:
    log.write(json.dumps(args) + "\\n")
state = json.loads(pathlib.Path(os.environ["APP_STATE"]).read_text())
if args == ["ls"]:
    print(json.dumps(state.get("ls", {"spaces": []})))
elif args == ["status"]:
    print(json.dumps(state.get("status", {})))
elif args[:1] == ["do"]:
    print(json.dumps({"ok": True}))
else:
    sys.exit(1)
'''


class AgentLauncherTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.project = self.root / "project with spaces"
        self.project.mkdir()
        self.server = FakeHerdrCoreServer()
        self.addCleanup(self.server.close)
        self.app_calls = self.root / "app-calls.jsonl"
        self.app_state = self.root / "app-state.json"
        self.app_state.write_text(json.dumps({
            "ls": {
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": str(self.project),
                    "tabs": [
                        {"id": "tb1", "name": "main", "terminals": [{"terminal": "t0", "pane": "p0"}]},
                        {"id": "tb2", "name": "adopt", "terminals": [{"terminal": "t1", "pane": "p1"}]},
                    ],
                }],
            },
            "status": {"space": "sp1", "tab": "tb1", "focused_pane": "p0", "agent": "t0"},
        }))
        fake_app = self.root / "herdr-app"
        fake_app.write_text(f"#!{sys.executable}\n{FAKE_HERDR_APP}")
        fake_app.chmod(0o755)
        for name in ("pi", "claude", "codex"):
            child = self.root / name
            child.write_text(f"#!{sys.executable}\n{CHILD}")
            child.chmod(0o755)
        self.server.terminals["t0"] = {
            "address": "t0",
            "name": None,
            "argv": ["pi"],
            "cwd": str(self.project),
            "labels": {"herdr.space": "sp1", "herdr.tab": "tb1"},
            "state": "live",
            "status": {"app": "pi", "state": "working"},
            "turn": 1,
            "status_ms": 100,
            "pid": 1000,
            "title": "supervisor",
        }
        self.environment = {key: value for key, value in os.environ.items()
                            if not key.startswith(("HERDR_", "HC_"))}
        self.environment.update(
            PATH=f"{self.root}:{os.environ['PATH']}",
            XDG_STATE_HOME=str(self.root / "state"),
            HC_TERMINAL_ID="t0",
            HC_TERMINAL_SOCKET=str(self.server.socket_path),
            APP_CALLS=str(self.app_calls),
            APP_STATE=str(self.app_state),
            AGENT_POLL_INTERVAL="0.02",
        )

    def clear_harness_env(self) -> None:
        for key in ("PI_SESSION_ID", "PI_CODING_AGENT", "CLAUDE_CODE_SESSION_ID",
                    "CLAUDE_SESSION_ID", "CLAUDECODE", "CODEX_THREAD_ID"):
            self.environment.pop(key, None)

    def run_agent(self, *args: str, code: int = 0) -> subprocess.CompletedProcess[str]:
        result = subprocess.run([str(LAUNCHER), "--cwd", str(self.project), *args],
                                env=self.environment, capture_output=True, text=True, timeout=15)
        self.assertEqual(code, result.returncode, result.stdout + result.stderr)
        return result

    def run_pane(self, *args: str, code: int = 0) -> subprocess.CompletedProcess[str]:
        result = subprocess.run([str(PANE), "--cwd", str(self.project), *args],
                                env=self.environment, capture_output=True, text=True, timeout=15)
        self.assertEqual(code, result.returncode, result.stdout + result.stderr)
        return result

    def app_commands(self) -> list[list[str]]:
        return [json.loads(line) for line in self.app_calls.read_text().splitlines()] if self.app_calls.exists() else []

    def test_local_exec_preserves_argv_environment_and_exit_status(self) -> None:
        literal = "quotes ' \" $HOME $(touch should-not-exist)\nnext line"
        self.environment["EXTRA"] = literal
        self.environment["CHILD_EXIT"] = "7"
        for kind in ("pi", "claude", "codex"):
            with self.subTest(kind=kind):
                result = self.run_agent("--wait", "--kind", kind, "Alice Smith", "--env", "EXTRA",
                                        "--", "--resume", literal, code=7)
                received = json.loads(result.stdout)
                prefix = [] if kind == "codex" else ["--name", "Alice Smith"]
                self.assertEqual(prefix + ["--resume", literal], received["args"])
                self.assertEqual(str(self.project), received["cwd"])
                self.assertEqual("Alice Smith", received["name"])
                self.assertEqual(literal, received["value"])
        self.assertFalse((self.project / "should-not-exist").exists())

    def test_dry_run_redacts_secrets_and_validates_flags_without_side_effects(self) -> None:
        self.environment["EXTRA"] = "exported-secret"
        native = ["--model", "example", "literal ' $HOME prompt"]
        for options in ([], ["--herdr-session", "default", "--workspace", "work",
                             "--pane-title", "Review", "--startup-timeout", "60"]):
            with self.subTest(options=options):
                result = self.run_agent("alice", *options, "--dry-run", "--env", "EXTRA",
                                        "--env", "TOKEN=inline-secret", "--", *native)
                plan = json.loads(result.stdout)
                self.assertTrue(plan["dry_run"])
                self.assertEqual(["pi", "--name", "alice", *native], plan["argv"])
                self.assertEqual(str(self.project), plan["cwd"])
                self.assertEqual({"AGENT_NAME": "<redacted>", "EXTRA": "<redacted>", "TOKEN": "<redacted>"}, plan["env"])
                for secret in ("exported-secret", "inline-secret"):
                    self.assertNotIn(secret, result.stdout + result.stderr)
                if options:
                    self.assertEqual("herdr-core", plan["herdr"]["runtime"])
                    self.assertEqual("default", plan["herdr"]["session"])
                    self.assertEqual("work", plan["herdr"]["workspace_label"])
                    self.assertEqual("Review", plan["herdr"]["pane_title"])
                    self.assertEqual(60, plan["herdr"]["startup_timeout_seconds"])
                else:
                    self.assertIsNone(plan["herdr"])

        for bad in (
            ("--herdr-session", "default"),
            ("--split", "down", "--workspace", "work"),
            ("--focus",),
            ("--tab", " "),
            ("--pane-title", "Review"),
            ("--startup-timeout", "60"),
            ("--herdr-session", "default", "--workspace", "work", "--pane-title", " "),
            ("--herdr-session", "default", "--workspace", "work", "--startup-timeout", "0"),
            ("--herdr-session", "default", "--workspace", "work", "--startup-timeout", "301"),
            ("--herdr-name", "Bad", "--herdr-session", "default", "--workspace", "work"),
            ("--label", "role=worker"),
            ("--herdr-session", "default", "--workspace", "work", "--label", "herdr.space=other"),
            ("--herdr-session", "default", "--workspace", "work", "--label", "repo=has space"),
        ):
            with self.subTest(bad=bad):
                self.run_agent("alice", *bad, code=2)
        for variable in ("HC_TERMINAL_ID=t9", "HERDR_PANE_ID=other", "AGENT_NAME=bob"):
            self.run_agent("alice", "--env", variable, code=1)
        self.assertEqual([], self.server.calls)

    def test_preset_and_auto_kind_detection_with_skill_prompt_normalization(self) -> None:
        fast = json.loads((ROOT / "ai/pi/launchers.json").read_text())["fast"]
        plan = json.loads(self.run_agent("alice", "--preset", "fast", "--dry-run", "--", "--no-session").stdout)
        self.assertEqual(
            ["pi", "--name", "alice", "--model", fast["model"], "--thinking", fast["thinking"], "--no-session"],
            plan["argv"],
        )
        self.run_agent("bob", "-k", "claude", "--preset", "fast", "--dry-run", code=2)
        self.assertIn("unknown Pi preset", self.run_agent("alice", "--preset", "missing", "--dry-run", code=1).stderr)

        self.clear_harness_env()
        self.environment["CLAUDECODE"] = "1"
        claude_plan = json.loads(self.run_agent(
            "bl-2", "-k", "auto", "-t", "-p", "/skill:backlog-implement BL-2", "--dry-run",
        ).stdout)
        self.assertEqual("claude", claude_plan["argv"][0])
        self.assertEqual("/backlog-implement BL-2", claude_plan["herdr"]["prompt"])
        self.assertIn("--preset is only supported with -k pi",
                      self.run_agent("bl-2", "-k", "auto", "--preset", "fast", "--dry-run", code=1).stderr)

        self.clear_harness_env()
        self.assertIn("Cannot detect caller agent kind",
                      self.run_agent("bl-3", "-k", "auto", "--dry-run", code=1).stderr)
        self.assertEqual([], self.server.calls)

    def test_launch_list_status_wait_any_and_close_in_herdr_core(self) -> None:
        self.clear_harness_env()
        # -k auto detects caller harness from herdr-core terminal.get and sends normalized prompt.
        launched = json.loads(self.run_agent(
            "bl-1", "-k", "auto", "-t", "bl-1", "-T", "BL-1: Fix", "-l", "role=worker", "-l", "bl=BL-1",
            "-e", "BL_SESSION=s1", "-p", "/skill:backlog-implement BL-1",
        ).stdout)["result"]["agent"]
        self.assertEqual("bl-1", launched["name"])
        self.assertEqual("t1", launched["terminal_id"])
        self.assertEqual("sp1", launched["workspace_id"])
        run_params = next(params for method, params in self.server.calls if method == "terminal.run")
        self.assertEqual("s1", run_params["env"]["BL_SESSION"])
        self.assertEqual("bl-1", run_params["env"]["AGENT_NAME"])
        self.assertEqual("sp1", run_params["labels"]["herdr.space"])
        self.assertNotIn("herdr.tab", run_params["labels"])
        self.assertEqual(("worker", "BL-1"), (run_params["labels"]["role"], run_params["labels"]["bl"]))
        send_params = next(params for method, params in self.server.calls if method == "terminal.send")
        self.assertEqual("/skill:backlog-implement BL-1", send_params["text"])
        self.assertIn(["do", "tab.rename", '{"id": "tb2", "name": "bl-1"}'], self.app_commands())
        self.assertIn(["do", "pane.rename", '{"pane": "p1", "name": "BL-1: Fix"}'], self.app_commands())

        # Codex automatically gets --no-daemon under herdr-core and $skill prompt.
        self.server.terminals["t0"]["status"]["app"] = "codex"
        codex_plan = json.loads(self.run_agent("c1", "-k", "codex", "-t", "-p", "/skill:foo", "--dry-run").stdout)
        self.assertEqual(["codex", "--no-daemon"], codex_plan["argv"])
        self.assertEqual("$foo", codex_plan["herdr"]["prompt"])

        # --list and --status normalize herdr-core terminals and focus.
        listed = json.loads(self.run_agent("--list").stdout)["result"]["agents"]
        by_id = {item["terminal_id"]: item for item in listed}
        self.assertTrue(by_id["t0"]["focused"])
        self.assertFalse(by_id["t1"]["focused"])
        status = json.loads(self.run_agent("--status", "bl-1").stdout)["result"]["agent"]
        self.assertEqual("working", status["agent_status"])

        # Linux XDG_RUNTIME_DIR/herdr-core/<session>.sock discovery works for --herdr-session.
        runtime_dir = Path(self.server.tmp.name) / "run"
        (runtime_dir / "herdr-core").mkdir(parents=True)
        (runtime_dir / "herdr-core" / "default.sock").symlink_to(self.server.socket_path)
        xdg_env = {k: v for k, v in self.environment.items() if not k.startswith("HC_")}
        xdg_env["XDG_RUNTIME_DIR"] = str(runtime_dir)
        xdg_list = subprocess.run(
            [str(LAUNCHER), "--list", "--herdr-session", "default"],
            env=xdg_env, capture_output=True, text=True, timeout=15,
        )
        self.assertEqual(0, xdg_list.returncode, xdg_list.stdout + xdg_list.stderr)
        self.assertIn("t0", [a["terminal_id"] for a in json.loads(xdg_list.stdout)["result"]["agents"]])

        # --wait-any wakes on state transitions, absent agents, and timeouts (exit 0 / 124).
        self.server.list_sequences = [
            [self.server.terminals["t0"], {**self.server.terminals["t1"], "status": {"app": "pi", "state": "working"}}],
            [self.server.terminals["t0"], {**self.server.terminals["t1"], "status": {"app": "pi", "state": "error"}}],
        ]
        woke = json.loads(self.run_agent("--wait-any", "bl-1", "--timeout", "5s").stdout)["result"]
        self.assertFalse(woke["timed_out"])
        self.assertEqual([("bl-1", "error")], [(m["name"], m["event"]) for m in woke["matched"]])

        self.server.list_sequences = []
        gone = json.loads(self.run_agent("--wait-any", "bl-1", "bl-missing", "--until", "done").stdout)["result"]
        self.assertEqual([("bl-missing", "absent")], [(m["name"], m["event"]) for m in gone["matched"]])
        self.assertFalse(gone["agents"]["bl-missing"]["present"])

        timed = json.loads(
            self.run_agent("--wait-any", "bl-1", "--timeout", "0s", "--exit-on-timeout", code=124).stdout
        )["result"]
        self.assertTrue(timed["timed_out"])

        for bad in (("--wait-any",), ("--wait-any", "BadName"), ("--wait-any", "bl-1", "-t"),
                    ("bl-1", "--timeout", "5s"), ("bl-1", "--until", "done"), ("bl-1", "--exit-on-timeout")):
            with self.subTest(bad=bad):
                self.run_agent(*bad, code=2)

        # --close closes the app pane when present, kills, and removes the terminal.
        self.app_state.write_text(json.dumps({
            "ls": {"spaces": [{"id": "sp1", "name": "repo", "tabs": [
                {"id": "tb2", "name": "bl-1", "terminals": [{"terminal": "t1", "pane": "p1"}]},
            ]}]},
            "status": {"focused_pane": "p0", "agent": "t0"},
        }))
        closed = json.loads(self.run_agent("--close", "bl-1").stdout)["result"]
        self.assertTrue(closed["closed"])
        self.assertIn(["do", "pane.close", '{"pane": "p1"}'], self.app_commands())
        self.assertNotIn("t1", self.server.terminals)

    def test_close_on_done_reports_blocked_and_respects_focus(self) -> None:
        self.server.get_sequences["t1"] = [
            {"address": "t1", "name": "rev", "argv": ["pi"], "cwd": str(self.project),
             "labels": {"herdr.space": "sp1"}, "state": "live",
             "status": {"app": "pi", "state": "idle"}, "turn": 0},
            {"address": "t1", "name": "rev", "argv": ["pi"], "cwd": str(self.project),
             "labels": {"herdr.space": "sp1"}, "state": "live",
             "status": {"app": "pi", "state": "working"}, "turn": 0},
            {"address": "t1", "name": "rev", "argv": ["pi"], "cwd": str(self.project),
             "labels": {"herdr.space": "sp1"}, "state": "live",
             "status": {"app": "pi", "state": "blocked"}, "turn": 0},
            {"address": "t1", "name": "rev", "argv": ["pi"], "cwd": str(self.project),
             "labels": {"herdr.space": "sp1"}, "state": "live",
             "status": {"app": "pi", "state": "done"}, "turn": 1},
            {"address": "t1", "name": "rev", "argv": ["pi"], "cwd": str(self.project),
             "labels": {"herdr.space": "sp1"}, "state": "live",
             "status": {"app": "pi", "state": "done"}, "turn": 1},
        ]
        result = self.run_agent("rev", "-t", "-p", "Review PR", "--close-on-done", "--retain-for", "0s")
        records = [json.loads(line)["result"] for line in result.stdout.splitlines()]
        self.assertTrue(any(r.get("blocked") is True for r in records))
        self.assertTrue(records[-1]["closed"])
        self.assertNotIn("t1", self.server.terminals)

        # Focused pane is left open at completion rather than closed out from under the user.
        self.app_state.write_text(json.dumps({
            "ls": {"spaces": [{"id": "sp1", "name": "repo", "tabs": [
                {"id": "tb2", "name": "rev2", "terminals": [{"terminal": "t2", "pane": "p2"}]},
            ]}]},
            "status": {"focused_pane": "p2", "agent": "t2"},
        }))
        self.server.get_sequences["t2"] = [
            {"address": "t2", "name": "rev2", "argv": ["pi"], "cwd": str(self.project),
             "labels": {"herdr.space": "sp1"}, "state": "live",
             "status": {"app": "pi", "state": "working"}, "turn": 0},
            {"address": "t2", "name": "rev2", "argv": ["pi"], "cwd": str(self.project),
             "labels": {"herdr.space": "sp1"}, "state": "live",
             "status": {"app": "pi", "state": "done"}, "turn": 1},
            {"address": "t2", "name": "rev2", "argv": ["pi"], "cwd": str(self.project),
             "labels": {"herdr.space": "sp1"}, "state": "live",
             "status": {"app": "pi", "state": "done"}, "turn": 1},
        ]
        focused_res = self.run_agent("rev2", "-t", "-p", "Review PR", "--close-on-done", "--retain-for", "0s")
        focused_last = json.loads(focused_res.stdout.splitlines()[-1])["result"]
        self.assertFalse(focused_last["closed"])
        self.assertEqual("focused", focused_last["reason"])
        self.assertIn("t2", self.server.terminals)

    def test_pane_runs_literal_argv_waits_stops_on_sigterm_and_detaches_on_sigint(self) -> None:
        self.server.execute_argv = True
        self.environment["EXTRA"] = "secret ' $HOME"
        output = self.root / "pane-out.json"
        cmd = [
            sys.executable,
            "-c",
            "import json, os, pathlib, sys; pathlib.Path(sys.argv[1]).write_text("
            "json.dumps({'arg': sys.argv[2], 'extra': os.environ.get('EXTRA')})); sys.exit(7)",
            str(output),
            "literal $HOME ; 'quoted'",
        ]
        self.run_pane("-e", "HC_TERMINAL_ID=t9", "--", "echo", code=1)
        self.assertEqual([], self.server.calls)

        result = self.run_pane("-s", "-e", "EXTRA", "--wait", "--close-on-exit", "--", *cmd, code=7)
        self.assertEqual({"pane_id": "t1", "exit_code": 7}, json.loads(result.stdout.splitlines()[-1])["result"])
        self.assertEqual(
            {"arg": "literal $HOME ; 'quoted'", "extra": "secret ' $HOME"},
            json.loads(output.read_text()),
        )
        run_params = next(params for method, params in self.server.calls if method == "terminal.run")
        self.assertEqual({"herdr.space": "sp1", "herdr.tab": "tb1"}, run_params["labels"])
        self.assertTrue(run_params["rm"])
        self.assertFalse(run_params["keep"])

        # SIGTERM stops the waited command; SIGINT detaches leaving the command alive.
        for stop_signal, expected_code, expects_stop in (
            (signal.SIGTERM, 143, True),
            (signal.SIGINT, 130, False),
        ):
            with self.subTest(signal=stop_signal.name):
                marker = self.root / f"started-{stop_signal.name}"
                waiter = subprocess.Popen(
                    [str(PANE), "--cwd", str(self.project), "--wait", "--close-on-exit", "--",
                     sys.executable, "-c",
                     "import os, pathlib, sys, time; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(30)",
                     str(marker)],
                    env=self.environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                )
                child_pid = None
                try:
                    deadline = time.monotonic() + 5
                    while not marker.exists() and time.monotonic() < deadline:
                        time.sleep(0.02)
                    self.assertTrue(marker.exists())
                    child_pid = int(marker.read_text())
                    waiter.send_signal(stop_signal)
                    stdout, stderr = waiter.communicate(timeout=5)
                    self.assertEqual(expected_code, waiter.returncode, stdout + stderr)
                    if expects_stop:
                        self.assertTrue(json.loads(stdout.splitlines()[-1])["result"]["stopped"])
                    else:
                        os.kill(child_pid, 0)
                finally:
                    if child_pid is not None:
                        try:
                            os.kill(child_pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    if waiter.poll() is None:
                        waiter.kill()
                        waiter.communicate(timeout=5)

    def test_sandbox_opt_in_wraps_worker_and_preserves_unsandboxed_default(self) -> None:
        fake_sandbox = self.root / "pi-sandbox"
        fake_sandbox.write_text("#!/bin/sh\nexit 0\n")
        fake_sandbox.chmod(0o755)
        self.environment["PI_SANDBOX_BIN"] = str(fake_sandbox)

        default_plan = json.loads(self.run_agent("alice", "-n").stdout)
        self.assertIsNone(default_plan["sandbox"])
        self.assertEqual(["pi", "--name", "alice"], default_plan["argv"])
        self.assertNotIn("PI_SANDBOX_PROFILE", default_plan["env"])

        worker_plan = json.loads(self.run_agent("alice", "--sandbox", "worker", "-n").stdout)
        self.assertEqual("worker", worker_plan["sandbox"])
        self.assertEqual(
            [str(fake_sandbox), "--profile", "worker", "--cwd", str(self.project), "--", "pi", "--name", "alice"],
            worker_plan["argv"],
        )
        self.assertIn("PI_SANDBOX_PROFILE", worker_plan["env"])

        dev_pi_plan = json.loads(self.run_agent("alice", "--sandbox", "dev", "-n").stdout)
        self.assertEqual("dev", dev_pi_plan["sandbox"])
        self.assertEqual(["pi", "--name", "alice"], dev_pi_plan["argv"])
        self.assertIn("PI_SANDBOX_PROFILE", dev_pi_plan["env"])

        dev_claude_plan = json.loads(self.run_agent("bob", "-k", "claude", "--sandbox", "dev", "-n").stdout)
        self.assertEqual("claude", dev_claude_plan["argv"][0])
        self.assertEqual("--settings", dev_claude_plan["argv"][1])
        self.assertEqual(["--name", "bob"], dev_claude_plan["argv"][3:])
        dev_claude_settings = json.loads(dev_claude_plan["argv"][2])
        dev_claude_sb = dev_claude_settings["sandbox"]
        self.assertTrue(dev_claude_sb["enabled"])
        self.assertTrue(dev_claude_sb["allowUnsandboxedCommands"])
        self.assertNotIn("enableWeakerNetworkIsolation", dev_claude_sb)
        if sys.platform == "darwin" and Path("/etc/ssl/cert.pem").is_file():
            self.assertEqual("/etc/ssl/cert.pem", dev_claude_settings["env"]["SSL_CERT_FILE"])
        self.assertIn("gh *", dev_claude_sb["excludedCommands"])
        self.assertIn("git commit *", dev_claude_sb["excludedCommands"])
        self.assertIn("git push *", dev_claude_sb["excludedCommands"])
        self.assertIn("git ls-remote *", dev_claude_sb["excludedCommands"])
        self.assertIn("git worktree *", dev_claude_sb["excludedCommands"])
        self.assertIn("wt *", dev_claude_sb["excludedCommands"])
        self.assertIn("mise exec worktrunk -- wt *", dev_claude_sb["excludedCommands"])
        self.assertIn("pr-review-record *", dev_claude_sb["excludedCommands"])
        self.assertNotIn("~/", dev_claude_sb["filesystem"]["denyRead"])
        self.assertIn("~/.ssh", dev_claude_sb["filesystem"]["denyRead"])
        self.assertIn("~/.gnupg/private-keys-v1.d", dev_claude_sb["filesystem"]["denyRead"])
        self.assertIn("~/dev/*/*/.env*", dev_claude_sb["filesystem"]["denyRead"])
        self.assertIn(str(self.project / ".env*"), dev_claude_sb["filesystem"]["denyRead"])
        self.assertIn("~/.ssh/*.pub", dev_claude_sb["filesystem"]["allowRead"])
        self.assertIn("~/.gnupg/pubring.kbx", dev_claude_sb["filesystem"]["allowRead"])
        self.assertIn("~/.gnupg/S.gpg-agent", dev_claude_sb["filesystem"]["allowWrite"])
        self.assertIn("~/.local/state/backlog", dev_claude_sb["filesystem"]["allowWrite"])
        self.assertIn("~/.local/state/worklease", dev_claude_sb["filesystem"]["allowWrite"])
        self.assertIn(str(self.project / ".env.local"), dev_claude_sb["filesystem"]["allowRead"])
        self.assertIn("~/.local/state/pr-review", dev_claude_sb["filesystem"]["allowWrite"])
        self.assertTrue(dev_claude_sb["network"]["allowAllUnixSockets"])
        self.assertEqual(["*"], dev_claude_sb["network"]["allowedDomains"])
        self.assertIn("com.apple.TrustEvaluationAgent", dev_claude_sb["network"]["allowMachLookup"])
        self.assertNotIn("com.apple.trustd.agent", dev_claude_sb["network"]["allowMachLookup"])

        worker_claude_plan = json.loads(
            self.run_agent("bob", "-k", "claude", "--sandbox", "worker", "-n").stdout
        )
        worker_claude_settings = json.loads(worker_claude_plan["argv"][2])
        worker_claude_sb = worker_claude_settings["sandbox"]
        self.assertFalse(worker_claude_sb["allowUnsandboxedCommands"])
        self.assertIn("~/", worker_claude_sb["filesystem"]["denyRead"])
        self.assertTrue(worker_claude_sb["network"]["strictAllowlist"])
        self.assertFalse(worker_claude_sb["network"]["allowAllUnixSockets"])
        self.assertNotIn("*", worker_claude_sb["network"]["allowedDomains"])
        self.assertNotIn("allowMachLookup", worker_claude_sb["network"])
        self.assertNotIn("enableWeakerNetworkIsolation", worker_claude_sb)
        self.assertNotIn("env", worker_claude_settings)
        self.assertNotIn("excludedCommands", worker_claude_sb)

        # Codex still wraps via pi-sandbox.
        dev_codex_plan = json.loads(self.run_agent("carol", "-k", "codex", "--sandbox", "dev", "-n").stdout)
        self.assertEqual(
            [str(fake_sandbox), "--profile", "dev", "--cwd", str(self.project), "--", "codex"],
            dev_codex_plan["argv"],
        )

        # Reject combining --sandbox with explicit Claude --settings.
        conflict = self.run_agent(
            "bob", "-k", "claude", "--sandbox", "dev", "-n", "--", "--settings", "{}",
            code=1,
        )
        self.assertIn("--settings", conflict.stderr)

        # Herdr agent kind inference recognizes pi wrapped behind pi-sandbox.
        self.server.terminals["t-sb"] = {
            "address": "t-sb",
            "name": "worker-1",
            "argv": [str(fake_sandbox), "--profile", "worker", "--cwd", str(self.project), "--", "pi", "--name", "worker-1"],
            "cwd": str(self.project),
            "labels": {"herdr.space": "sp1"},
            "state": "live",
            "status": None,
            "turn": 0,
        }
        listed = json.loads(self.run_agent("--list").stdout)["result"]["agents"]
        matched = next(item for item in listed if item["name"] == "worker-1")
        self.assertEqual("pi", matched["agent"])

    def test_workspace_lookup_falls_back_to_where_label_and_ignores_remote_spaces(self) -> None:
        # Simulate a remote/headless machine with no herdr-app binary and a user-created space
        # whose terminals only carry herdr-app's `herdr.space`, `herdr.tab`, and `where` labels.
        subdir = self.project / "apps" / "api"
        subdir.mkdir(parents=True)
        self.server.terminals = {
            "t3": {
                "address": "t3",
                "name": None,
                "argv": ["zsh"],
                "cwd": str(self.project),
                "foreground": {"cwd": str(subdir)},
                "labels": {"herdr.space": "sp-existing", "herdr.tab": "tb-main", "where": "smartcall / 1"},
                "state": "live",
                "status": None,
                "turn": 0,
            },
            # Remote terminal with same name/cwd must be ignored on local core.
            "ps/t9": {
                "address": "ps/t9",
                "name": None,
                "argv": ["zsh"],
                "cwd": str(self.project),
                "labels": {"herdr.space": "sp-remote", "herdr.tab": "tb-remote", "where": "smartcall / 1"},
                "state": "live",
                "status": None,
                "turn": 0,
            },
        }
        # Point herdr-app to a failing stub so herdr_app("ls") returns None.
        fake_app = self.root / "herdr-app"
        fake_app.write_text("#!/bin/sh\nexit 1\n")
        fake_app.chmod(0o755)
        self.environment["HC_SOCKET"] = str(self.server.socket_path)
        self.environment["HC_SESSION"] = "default"
        self.environment.pop("HC_TERMINAL_ID", None)

        self.run_agent(
            "review-smartcall", "-w", "smartcall", "-t", "review", "--reuse-tab",
            "--herdr-session", "default",
        )
        run_params = [params for method, params in self.server.calls if method == "terminal.run"][-1]
        self.assertEqual("sp-existing", run_params["labels"]["herdr.space"])
        self.assertNotIn("herdr.tab", run_params["labels"])

        # When a tab with matching `where` tab name already exists, --reuse-tab reuses its herdr.tab.
        self.server.terminals["t4"] = {
            "address": "t4",
            "name": None,
            "argv": ["zsh"],
            "cwd": str(self.project),
            "labels": {"herdr.space": "sp-existing", "herdr.tab": "tb-review", "where": "smartcall / review"},
            "state": "live",
            "status": None,
            "turn": 0,
        }
        self.run_agent(
            "review-smartcall-2", "-w", "smartcall", "-t", "review", "--reuse-tab",
            "--herdr-session", "default",
        )
        reuse_params = [params for method, params in self.server.calls if method == "terminal.run"][-1]
        self.assertEqual("sp-existing", reuse_params["labels"]["herdr.space"])
        self.assertEqual("tb-review", reuse_params["labels"]["herdr.tab"])

        # With herdr-app available, remote spaces (machine != null) are ignored for local placement.
        fake_app.write_text(f"#!{sys.executable}\n{FAKE_HERDR_APP}")
        fake_app.chmod(0o755)
        self.app_state.write_text(json.dumps({
            "ls": {
                "spaces": [
                    {
                        "id": "ps/sp-remote",
                        "name": "smartcall",
                        "folder": str(self.project),
                        "machine": "ps",
                        "tabs": [{"id": "ps/tb1", "name": "1", "terminals": [{"terminal": "ps/t9", "pane": "ps/p9"}]}],
                    },
                    {
                        "id": "sp-existing",
                        "name": "smartcall",
                        "folder": "/other/folder",
                        "machine": None,
                        "tabs": [{"id": "tb-main", "name": "1", "terminals": [{"terminal": "t3", "pane": "p3"}]}],
                    },
                ],
            },
            "status": {},
        }))
        self.run_agent(
            "babysit-smartcall", "-w", "smartcall", "-t", "babysit", "--reuse-tab",
            "--herdr-session", "default",
        )
        local_params = [params for method, params in self.server.calls if method == "terminal.run"][-1]
        self.assertEqual("sp-existing", local_params["labels"]["herdr.space"])
        self.assertNotIn("herdr.tab", local_params["labels"])


if __name__ == "__main__":
    unittest.main()

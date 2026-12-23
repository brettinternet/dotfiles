from __future__ import annotations

import json
import os
import signal
import socket
import threading
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
LAUNCHER = ROOT / "ai/.bin/agent"
PANE = ROOT / "base/.bin/pane"

# A process-boundary stand-in: record actual argv/env and answer Herdr's JSON API.
CHILD = '''import json, os, pathlib, subprocess, sys
args = sys.argv[1:]
with open(os.environ["CALLS"], "a") as log:
    log.write(json.dumps(args) + "\\n")
if pathlib.Path(sys.argv[0]).name != "herdr":
    print(json.dumps({"args": args, "cwd": os.getcwd(),
                      "name": os.environ.get("AGENT_NAME"),
                      "value": os.environ.get("EXTRA")}))
    sys.exit(int(os.environ.get("CHILD_EXIT", "0")))
if args[:1] == ["--session"]:
    args = args[2:]
state = json.loads(pathlib.Path(os.environ["STATE"]).read_text())
command = " ".join(args[:2])
if command == state.get("fail"):
    if state.get("error_code"):
        print(json.dumps({"error": {"code": state["error_code"]}}), file=sys.stderr)
    else:
        print("sensitive diagnostic: " + os.environ.get("EXTRA", ""), file=sys.stderr)
    sys.exit(1)
if command == "agent list":
    if state.get("agent_lists"):
        agents = state["agent_lists"][0]
        if len(state["agent_lists"]) > 1 or not state.get("repeat_last"):
            state["agent_lists"].pop(0)
        pathlib.Path(os.environ["STATE"]).write_text(json.dumps(state))
        result = {"agents": agents}
    else:
        result = {"agents": state.get("agents", [])}
elif command == "pane current":
    result = {"pane": state.get("current_pane", {})}
elif command == "workspace list":
    result = {"workspaces": state.get("workspaces", [])}
elif command == "tab list":
    result = {"tabs": state.get("tabs", [])}
elif command == "pane list":
    result = {"panes": state["panes"][args[-1]]}
elif command in ("workspace create", "tab create", "pane split"):
    state["launch_cwd"] = args[args.index("--cwd") + 1]
    state["launch_env"] = dict(args[index + 1].split("=", 1) for index, word in enumerate(args) if word == "--env")
    pathlib.Path(os.environ["STATE"]).write_text(json.dumps(state))
    result = {"root_pane": {"pane_id": "w9:p1"},
              "pane": {"pane_id": "w9:p1"}, "tab": {"tab_id": "w9:t1"}}
elif command in ("tab rename", "pane rename", "pane close"):
    if command == "pane close" and state.get("agent_pid"):
        import signal
        os.kill(state["agent_pid"], signal.SIGTERM)
    result = {}
elif command == "pane run" and state.get("canonical_rejections"):
    state["canonical_rejections"] -= 1
    pathlib.Path(os.environ["STATE"]).write_text(json.dumps(state))
    print(json.dumps({"error": {"code": "pane_send_failed", "message": "terminal is in canonical mode"}}),
          file=sys.stderr)
    sys.exit(1)
elif command == "pane run":
    run = subprocess.Popen if state.get("async_run") else subprocess.run
    run(["sh", "-c", args[3]], cwd=state["launch_cwd"],
                   env={**os.environ, **state["launch_env"], "HERDR_PANE_ID": "w9:p1"},
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   start_new_session=True)
    sys.exit(0)  # Herdr pane run returns no JSON; command exit is not submission exit.
elif command == "pane process-info":
    result = {"process_info": state["process_info"]}
elif command == "pane get":
    result = {"pane": {"pane_id": args[2]}}
elif command == "agent start" and state.get("busy_starts"):
    state["busy_starts"] -= 1
    pathlib.Path(os.environ["STATE"]).write_text(json.dumps(state))
    print(json.dumps({"error": {"code": "agent_pane_busy"}}), file=sys.stderr)
    sys.exit(1)
elif command == "agent start":
    result = {"agent": {**state.get("started", {}), "pane_id": "w9:p1", "name": args[2]}}
elif command == "agent prompt":
    result = {"agent": {**state.get("started", {}), "pane_id": args[2], "agent_status": "working"}}
elif command == "agent get":
    snapshot = state["snapshots"][0]
    if len(state["snapshots"]) > 1 or not state.get("repeat_last"):
        state["snapshots"].pop(0)
    pathlib.Path(os.environ["STATE"]).write_text(json.dumps(state))
    if snapshot.get("error_code"):
        print(json.dumps({"error": {"code": snapshot["error_code"]}}), file=sys.stderr)
        sys.exit(1)
    if snapshot.get("exit_agent"):
        import signal
        os.kill(snapshot["exit_agent"], signal.SIGTERM)
        print(json.dumps({"error": {"code": "agent_not_found"}}), file=sys.stderr)
        sys.exit(1)
    result = {"agent": snapshot}
else:
    raise AssertionError(args)
print(json.dumps({"result": result}))
'''


class AgentLauncherTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.calls = self.root / "calls.jsonl"
        self.state = self.root / "state.json"
        self.state.write_text("{}")
        self.project = self.root / "project with spaces"
        self.project.mkdir()
        self.environment = {key: value for key, value in os.environ.items()
                            if not key.startswith(("HERDR_", "HC_"))}
        self.environment.update(PATH=f"{self.root}:{os.environ['PATH']}",
                                XDG_STATE_HOME=str(self.root / "state"),
                                CALLS=str(self.calls), STATE=str(self.state),
                                AGENT_POLL_INTERVAL="0.02")
        for name in ("herdr", "pi", "claude", "codex"):
            child = self.root / name
            child.write_text(f"#!{sys.executable}\n{CHILD}")
            child.chmod(0o755)

    def run_agent(self, *args: str, code: int = 0) -> subprocess.CompletedProcess[str]:
        result = subprocess.run([str(LAUNCHER), "--cwd", str(self.project), *args],
                                env=self.environment, capture_output=True, text=True, timeout=30)
        self.assertEqual(code, result.returncode, result.stdout + result.stderr)
        return result

    def commands(self) -> list[list[str]]:
        return [json.loads(line) for line in self.calls.read_text().splitlines()] if self.calls.exists() else []

    def run_pane(self, *args: str, code: int = 0) -> subprocess.CompletedProcess[str]:
        result = subprocess.run([str(PANE), "--cwd", str(self.project), *args],
                                env=self.environment, capture_output=True, text=True, timeout=30)
        self.assertEqual(code, result.returncode, result.stdout + result.stderr)
        return result

    def test_pane_runs_literal_argv_and_keeps_output_pane_unless_close_requested(self) -> None:
        self.environment.update(HERDR_ENV="1", HERDR_PANE_ID="caller:p1", EXTRA="secret ' $HOME")
        output = self.root / "received.json"
        command = [sys.executable, "-c",
                   "import json, os, pathlib, sys; pathlib.Path(sys.argv[1]).write_text("
                   "json.dumps([sys.argv[2:], os.getcwd(), os.environ['EXTRA']])); sys.exit(7)",
                   str(output), "", "quotes ' \\\" $HOME $(touch unexpected) ; echo bad", "line\\nnext"]
        for close in (False, True):
            with self.subTest(close=close):
                self.calls.write_text("")
                result = self.run_pane(*(["--close-on-exit"] if close else []), "-e", "EXTRA", "--", *command)
                self.assertEqual({"pane_id": "w9:p1", "submitted": True}, json.loads(result.stdout)["result"])
                self.assertEqual([command[4:], str(self.project), self.environment["EXTRA"]], json.loads(output.read_text()))
                self.assertFalse((self.project / "unexpected").exists())
                calls = self.commands()
                self.assertEqual(["pane", "split", "--current", "--direction", "right"], calls[0][:5])
                self.assertEqual([["pane", "close", "w9:p1"]] if close else [],
                                 [call for call in calls if call[:2] == ["pane", "close"]])

    def test_pane_wait_returns_command_status_including_close_on_exit(self) -> None:
        self.environment.update(HERDR_ENV="1", HERDR_PANE_ID="caller:p1")
        for close in (False, True):
            with self.subTest(close=close):
                self.calls.write_text("")
                result = self.run_pane("--wait", *(["--close-on-exit"] if close else []),
                                       "--", sys.executable, "-c", "raise SystemExit(7)", code=7)
                self.assertEqual({"pane_id": "w9:p1", "exit_code": 7},
                                 json.loads(result.stdout.splitlines()[-1])["result"])
                self.assertEqual(close, any(call[:2] == ["pane", "close"] for call in self.commands()))

    def test_pane_wait_blocks_and_sigterm_stops_while_ctrl_c_detaches(self) -> None:
        self.environment.update(HERDR_ENV="1", HERDR_PANE_ID="caller:p1")
        for cancel in (None, signal.SIGTERM, signal.SIGINT):
            with self.subTest(cancel=cancel):
                self.calls.write_text("")
                self.state.write_text(json.dumps({"async_run": True}))
                gate = self.root / f"release-{cancel}"
                finished = self.root / f"finished-{cancel}"
                command = ("import pathlib, sys, time; gate = pathlib.Path(sys.argv[1]); "
                           "deadline = time.monotonic() + 10\n"
                           "while not gate.exists() and time.monotonic() < deadline: time.sleep(0.02)\n"
                           "pathlib.Path(sys.argv[2]).write_text('finished'); sys.exit(7)")
                with subprocess.Popen([str(PANE), "--wait", "--", sys.executable, "-c", command,
                                       str(gate), str(finished)],
                                      env=self.environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                      text=True) as process:
                    try:
                        self.assertTrue(json.loads(process.stdout.readline())["result"]["submitted"])
                        self.assertIsNone(process.poll())
                        if cancel == signal.SIGTERM:
                            process.terminate()
                            stdout, stderr = process.communicate(timeout=10)
                            self.assertEqual(143, process.returncode, stderr)
                            self.assertEqual({"pane_id": "w9:p1", "exit_code": 143, "stopped": True},
                                             json.loads(stdout)["result"])
                        elif cancel == signal.SIGINT:
                            process.send_signal(signal.SIGINT)
                            _, stderr = process.communicate(timeout=5)
                            self.assertEqual(130, process.returncode)
                            self.assertIn("retained Herdr pane", stderr)
                        else:
                            gate.write_text("go")
                            stdout, stderr = process.communicate(timeout=5)
                            self.assertEqual(7, process.returncode, stderr)
                            self.assertEqual(7, json.loads(stdout)["result"]["exit_code"])
                        self.assertFalse(any(call[:2] == ["pane", "close"] for call in self.commands()))
                    finally:
                        gate.write_text("go")
                        if process.poll() is None:
                            process.kill()
                            process.communicate(timeout=5)
                        deadline = time.monotonic() + (1 if cancel == signal.SIGTERM else 5)
                        while not finished.exists() and time.monotonic() < deadline:
                            time.sleep(0.02)
                        # Only a supervisor's SIGTERM stops the work; Ctrl-C leaves it running.
                        self.assertEqual(cancel != signal.SIGTERM, finished.exists())

    def test_pane_wait_fails_if_bootstrap_dies_even_when_pane_survives(self) -> None:
        self.environment.update(HERDR_ENV="1", HERDR_PANE_ID="caller:p1")
        # The command kills its bootstrap, but the pane's shell survives.
        self.state.write_text("{}")
        result = self.run_pane("--wait", "--", sys.executable, "-c",
                               "import os, signal; os.kill(os.getppid(), signal.SIGKILL)", code=1)
        self.assertIn("retained Herdr pane", result.stderr)
        self.assertIn("without reporting completion", result.stderr)

    def test_pane_reuses_workspace_and_tab_without_touching_agents(self) -> None:
        state = self.reuse_state()
        state["workspaces"] = [{"label": "work", "workspace_id": "w1"}]
        state["panes"]["w1"][0]["cwd"] = str(self.project)
        self.state.write_text(json.dumps(state))
        self.run_pane("-w", "work", "-t", "review", "--reuse-tab", "--", "echo", "test")
        calls = self.commands()
        self.assertTrue(any(call[:3] == ["pane", "split", "w1:p1"] for call in calls))
        self.assertFalse(any(call[0] == "agent" or "close" in call or "create" in call for call in calls))

    def test_pane_dry_run_routing_validation_and_failed_submission(self) -> None:
        self.environment.update(HERDR_ENV="1", HERDR_PANE_ID="caller:p1")
        result = self.run_pane("--dry-run", "-e", "TOKEN=secret", "--", "echo", "test")
        self.assertNotIn("secret", result.stdout)
        self.assertEqual(["echo", "test"], json.loads(result.stdout)["argv"])
        for options in (("--",), ("--herdr-session", "other", "--", "echo"),
                        ("-s", "-w", "work", "--", "echo")):
            self.run_pane(*options, code=2)
        self.run_pane("-e", "HERDR_PANE_ID=wrong", "--", "echo", code=1)
        self.assertEqual([], self.commands())
        self.state.write_text(json.dumps({"fail": "pane run"}))
        result = self.run_pane("--", "echo", code=1)
        self.assertIn("retained Herdr pane w9:p1", result.stderr)
        self.assertFalse(any("close" in call for call in self.commands()))
        self.assertEqual(1, sum(call[:2] == ["pane", "run"] for call in self.commands()))
        # Only Herdr's pre-send rejection from a still-starting shell is retried.
        self.calls.write_text("")
        self.state.write_text(json.dumps({"canonical_rejections": 2}))
        self.run_pane("--", "echo", "test")
        self.assertEqual(3, sum(call[:2] == ["pane", "run"] for call in self.commands()))

    def test_agent_list_routes_session_and_never_mutates(self) -> None:
        agents = [{"name": "alice", "pane_id": "w1:p1"}]
        self.state.write_text(json.dumps({"agents": agents}))
        result = self.run_agent("--list", "--herdr-session", "other")
        self.assertEqual(agents, json.loads(result.stdout)["result"]["agents"])
        self.assertEqual([["--session", "other", "agent", "list"]], self.commands())
        self.calls.write_text("")
        self.run_agent("--list", "--herdr-session", "other", "--dry-run")
        self.run_agent("alice", "--list", code=2)
        self.assertEqual([], self.commands())

    def test_agent_status_routes_exact_name_without_mutation(self) -> None:
        snapshot = {"name": "alice", "agent_status": "working", "pane_id": "w1:p1"}
        self.state.write_text(json.dumps({"snapshots": [snapshot]}))
        result = self.run_agent("--status", "alice", "--herdr-session", "other")
        self.assertEqual(snapshot, json.loads(result.stdout)["result"]["agent"])
        self.assertEqual([["--session", "other", "agent", "get", "alice"]], self.commands())
        self.calls.write_text("")
        self.run_agent("--status", "alice", "--herdr-session", "other", "--dry-run")
        self.run_agent("--status", "alice", "--close-on-done", code=2)
        self.run_agent("alice", "--close-on-done", code=2)
        self.assertEqual([], self.commands())

    def watch_identity(self) -> dict:
        self.environment.update(HERDR_ENV="1", HERDR_WORKSPACE_ID="caller")
        return {"pane_id": "w9:p1", "name": "alice", "terminal_id": "term-1", "agent": "pi",
                "agent_session": {"kind": "path", "value": "/session/one"},
                "agent_status": "idle", "state_change_seq": 1}

    def test_close_on_done_requires_work_and_rechecks_completion(self) -> None:
        identity = self.watch_identity()
        statuses = ["idle", "done", "working", "working", "done", "done"]
        snapshots = [{**identity, "agent_status": status, "state_change_seq": min(index, 4) + 1}
                     for index, status in enumerate(statuses)]
        for options in (("--close-on-done",), ("--close-on-done", "--wait")):
            with self.subTest(options=options), subprocess.Popen(["pi", "-c", "import time; time.sleep(30)"],
                                                                executable=sys.executable) as child:
                self.calls.write_text("")
                self.state.write_text(json.dumps({"started": identity,
                                                   "snapshots": ([identity] if "--wait" in options else []) + snapshots,
                                                   "agent_pid": child.pid, "process_info": self.process_info(child.pid)}))
                try:
                    result = self.run_agent("alice", "-t", *options)
                    calls = self.commands()
                    self.assertEqual(6 + int("--wait" in options), sum(call[:2] == ["agent", "get"] for call in calls))
                    self.assertEqual(1, sum(call[:2] == ["pane", "close"] for call in calls))
                    if "--wait" in options:
                        self.assertTrue(json.loads(result.stdout.splitlines()[-1])["result"]["exited"])
                finally:
                    if child.poll() is None:
                        child.terminate()

    def test_prompt_is_submitted_after_readiness_and_counts_as_work(self) -> None:
        # A native prompt keeps Herdr's start readiness check from passing, so every scheduled launch failed.
        # Herdr also rejects a new pane until its shell reaches a prompt, which intermittently failed launches.
        identity = self.watch_identity()
        done = {**identity, "agent_status": "done", "state_change_seq": 3}
        self.state.write_text(json.dumps({"started": identity, "snapshots": [done, done], "busy_starts": 2}))
        self.run_agent("alice", "-t", "--close-on-done", "--prompt", "Review it")
        calls = self.commands()
        starts = [call for call in calls if call[:2] == ["agent", "start"]]
        self.assertEqual(3, len(starts))
        start = starts[-1]
        self.assertNotIn("Review it", start)
        prompt = next(call for call in calls if call[:2] == ["agent", "prompt"])
        self.assertLess(calls.index(start), calls.index(prompt))
        self.assertEqual(["w9:p1", "Review it"], prompt[2:4])
        self.assertEqual(["pane", "close", "w9:p1"], calls[-1][:3])

    def test_close_on_done_accepts_idle_and_manual_close_after_completion(self) -> None:
        identity = self.watch_identity()
        for status in ("idle", "done"):
            settled = {**identity, "agent_status": status, "state_change_seq": 3}
            for error in (None, "agent_not_found", "connection_failed"):
                with self.subTest(status=status, error=error):
                    self.calls.write_text("")
                    self.state.write_text(json.dumps({"started": identity, "snapshots": [
                        settled, {"error_code": error} if error else settled]}))
                    result = self.run_agent("alice", "-t", "--close-on-done", "--prompt", "Review it",
                                            code=1 if error == "connection_failed" else 0)
                    closes = [call for call in self.commands() if call[:2] == ["pane", "close"]]
                    self.assertEqual(0 if error else 1, len(closes))
                    if error == "agent_not_found":
                        self.assertEqual("already_closed", json.loads(result.stdout.splitlines()[-1])["result"]["reason"])
                        self.assertNotIn("retained Herdr pane", result.stderr)

    def test_retention_delays_close_and_respects_manual_close_and_new_activity(self) -> None:
        identity = self.watch_identity()
        done = {**identity, "agent_status": "done", "state_change_seq": 3}
        working = {**identity, "agent_status": "working", "state_change_seq": 4}
        cases = [
            ("elapsed", [done], 0, True),
            ("manual", [done, done, {"error_code": "agent_not_found"}], 0, False),
            ("resumed", [done, done, working, {**done, "state_change_seq": 5}], 0, True),
            ("focused", [done, done, {**done, "focused": True}], 0, False),
            ("taken_over", [done, done, {**working, "focused": True}], 0, False),
            ("taken_over_blocked", [done, done, {**done, "agent_status": "blocked", "focused": True}], 0, False),
            ("replaced", [done, done, {**done, "terminal_id": "replacement"}], 1, False),
            # A blocked agent waits on the user; the job must outlast the answer instead of failing.
            ("blocked", [{**done, "agent_status": "blocked"}, {**done, "agent_status": "blocked"}, working,
                         done, done, {**done, "agent_status": "blocked"}, {**done, "state_change_seq": 5}], 0, True),
        ]
        for label, snapshots, code, closed in cases:
            with self.subTest(label=label):
                self.calls.write_text("")
                self.state.write_text(json.dumps({"started": identity, "snapshots": snapshots, "repeat_last": True}))
                saved_poll = self.environment.get("AGENT_POLL_INTERVAL")
                if label == "resumed":
                    self.environment["AGENT_POLL_INTERVAL"] = "0.5"
                try:
                    start = time.monotonic()
                    result = self.run_agent("alice", "-t", "--close-on-done", "--retain-for", "1s",
                                            "--prompt", "Review it", code=code)
                    elapsed = time.monotonic() - start
                finally:
                    if saved_poll is not None:
                        self.environment["AGENT_POLL_INTERVAL"] = saved_poll
                self.assertEqual(closed, any(call[:2] == ["pane", "close"] for call in self.commands()))
                if closed or label == "focused":
                    self.assertGreaterEqual(elapsed, 2 if label == "resumed" else 1)
                if label == "manual":
                    self.assertEqual("already_closed", json.loads(result.stdout.splitlines()[-1])["result"]["reason"])
                if label == "blocked":
                    self.assertEqual(2, result.stdout.count('"blocked": true'))
                if label.startswith("taken_over"):
                    self.assertEqual("taken_over", json.loads(result.stdout.splitlines()[-1])["result"]["reason"])

    def test_retention_duration_validation(self) -> None:
        self.watch_identity()
        for duration, seconds in (("0s", 0), ("30m", 1800), ("2h", 7200)):
            result = self.run_agent("alice", "-t", "--close-on-done", "--retain-for", duration, "--dry-run")
            self.assertEqual(seconds, json.loads(result.stdout)["herdr"]["retention_seconds"])
        for duration in ("-1s", "forever", "30", "1.5m"):
            self.run_agent("alice", "-t", "--close-on-done", f"--retain-for={duration}", "--dry-run", code=2)
        self.run_agent("alice", "-t", "--retain-for", "30m", "--dry-run", code=2)
        self.assertEqual([], self.commands())

    def test_close_on_done_keeps_a_focused_pane(self) -> None:
        # Scheduled passes must not yank a pane out from under the user reading it.
        identity = self.watch_identity()
        done = {**identity, "agent_status": "done", "state_change_seq": 3, "focused": True}
        self.state.write_text(json.dumps({"started": identity, "snapshots": [done, done]}))
        result = self.run_agent("alice", "-t", "--close-on-done", "--prompt", "Review it")
        self.assertFalse(any(call[:2] == ["pane", "close"] for call in self.commands()))
        self.assertEqual("focused", json.loads(result.stdout.splitlines()[-1])["result"]["reason"])

    def test_close_on_done_cancels_on_uncertainty_without_closing(self) -> None:
        identity = self.watch_identity()
        working = {**identity, "agent_status": "working", "state_change_seq": 2}
        done = {**identity, "agent_status": "done", "state_change_seq": 3}
        cases = [
            {"snapshots": [working, {**done, "agent_status": "unknown"}]},
            {"snapshots": [working, done, {**done, "agent_session": {"value": "/session/two"}}]},
            {"snapshots": [working, done, {**working, "state_change_seq": 4}]},
            {"fail": "agent get"},
            {"snapshots": [working, {"error_code": "agent_not_found"}]},
            {"snapshots": [identity, {"error_code": "agent_not_found"}]},
            {"started": {}},
            {"started": {**working, "state_change_seq": None}, "snapshots": [done, done]},
        ]
        for state in cases:
            with self.subTest(state=state):
                self.calls.write_text("")
                self.state.write_text(json.dumps({"started": identity, **state}))
                result = self.run_agent("alice", "-t", "--close-on-done", code=1)
                self.assertIn("retained Herdr pane w9:p1", result.stderr)
                self.assertFalse(any(call[:2] == ["pane", "close"] for call in self.commands()))

    @staticmethod
    def process_info(pid: int) -> dict:
        return {"foreground_process_group_id": pid, "shell_pid": os.getpid(),
                "foreground_processes": [{"pid": pid}]}

    def test_agent_wait_tracks_process_not_lifecycle_and_keeps_pane(self) -> None:
        identity = self.watch_identity()
        for status, close in (("idle", False), ("done", False), ("blocked", False), ("unknown", False), ("blocked", True)):
            with self.subTest(status=status, close=close):
                self.calls.write_text("")
                with subprocess.Popen(["pi", "-c", "import time; time.sleep(30)"], executable=sys.executable) as child:
                    self.state.write_text(json.dumps({"started": {**identity, "agent_status": status},
                                                       "snapshots": [identity], "process_info": self.process_info(child.pid)}))
                    with subprocess.Popen([str(LAUNCHER), "alice", "-t", "--wait",
                                           *(["--close-on-done"] if close else [])], env=self.environment,
                                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as waiter:
                        try:
                            json.loads(waiter.stdout.readline())  # Start acknowledged, process still alive.
                            os.kill(child.pid, signal.SIGSTOP)
                            time.sleep(0.7)
                            self.assertIsNone(waiter.poll(), "Neither a settled state nor suspension is process exit")
                            os.kill(child.pid, signal.SIGCONT)
                            child.terminate()
                            stdout, stderr = waiter.communicate(timeout=5)
                            self.assertEqual(0, waiter.returncode, stderr)
                            if close:
                                self.assertIn("auto-close cancelled", stderr)
                            result = json.loads(stdout.splitlines()[-1])["result"]
                            self.assertTrue(result["exited"])
                            self.assertIsNone(result["exit_code"])
                            self.assertFalse(any(call[:2] == ["pane", "close"] for call in self.commands()))
                        finally:
                            if child.poll() is None:
                                os.kill(child.pid, signal.SIGCONT)
                                child.terminate()
                            if waiter.poll() is None:
                                waiter.kill()
                                waiter.communicate(timeout=5)

    def test_agent_wait_rejects_unrelated_foreground_job(self) -> None:
        identity = self.watch_identity()
        with subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"]) as child:
            try:
                self.state.write_text(json.dumps({"started": identity, "snapshots": [identity],
                                                   "process_info": self.process_info(child.pid)}))
                result = self.run_agent("alice", "-t", "--wait", code=1)
                self.assertIn("not the launched agent", result.stderr)
                self.assertIsNone(child.poll())
            finally:
                child.terminate()

    def test_agent_wait_observes_exit_racing_auto_close_query(self) -> None:
        identity = {**self.watch_identity(), "agent_status": "working"}
        with subprocess.Popen(["pi", "-c", "import time; time.sleep(30)"], executable=sys.executable) as child:
            try:
                self.state.write_text(json.dumps({"started": identity, "snapshots": [identity, {"exit_agent": child.pid}],
                                                   "process_info": self.process_info(child.pid)}))
                result = self.run_agent("alice", "-t", "--wait", "--close-on-done")
                self.assertTrue(json.loads(result.stdout.splitlines()[-1])["result"]["exited"])
                self.assertFalse(any(call[:2] == ["pane", "close"] for call in self.commands()))
            finally:
                if child.poll() is None:
                    child.terminate()

    def test_agent_wait_sigterm_closes_only_the_exact_agent_and_ctrl_c_detaches(self) -> None:
        identity = self.watch_identity()
        moved = {**identity, "agent_session": {"kind": "path", "value": "/session/two"}}
        for sent, current, code, close in ((signal.SIGTERM, identity, 143, True),
                                           (signal.SIGTERM, moved, 143, False),
                                           (signal.SIGINT, identity, 130, False)):
            with self.subTest(signal=sent.name, close=close):
                self.calls.write_text("")
                with subprocess.Popen(["pi", "-c", "import time; time.sleep(30)"], executable=sys.executable) as child:
                    self.state.write_text(json.dumps({"started": identity, "snapshots": [identity, current],
                                                       "agent_pid": child.pid,
                                                       "process_info": self.process_info(child.pid)}))
                    with subprocess.Popen([str(LAUNCHER), "alice", "-t", "--wait"], env=self.environment,
                                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as waiter:
                        try:
                            json.loads(waiter.stdout.readline())
                            deadline = time.monotonic() + 5  # Signal only once the process is pinned.
                            while (not any(call[:2] == ["agent", "get"] for call in self.commands())
                                   and time.monotonic() < deadline):
                                time.sleep(0.02)
                            time.sleep(0.3)
                            waiter.send_signal(sent)
                            _, stderr = waiter.communicate(timeout=5)
                            self.assertEqual(code, waiter.returncode, stderr)
                            self.assertEqual(close, any(call[:2] == ["pane", "close"] for call in self.commands()))
                            if close:
                                child.wait(timeout=5)  # Closing the pane stopped the agent.
                            else:
                                self.assertIsNone(child.poll(), "A detach or unverified stop keeps the agent")
                                self.assertIn("retained Herdr pane", stderr)
                        finally:
                            if waiter.poll() is None:
                                waiter.kill()
                                waiter.communicate(timeout=5)
                            if child.poll() is None:
                                child.terminate()

    def test_pane_wait_reports_external_close_without_inventing_exit_code(self) -> None:
        self.environment.update(HERDR_ENV="1", HERDR_PANE_ID="caller:p1")
        self.state.write_text(json.dumps({"fail": "pane get", "error_code": "pane_not_found"}))
        result = self.run_pane("--wait", "--", sys.executable, "-c",
                               "import os, signal; os.kill(os.getppid(), signal.SIGKILL)", code=1)
        self.assertEqual({"pane_id": "w9:p1", "closed": True, "exit_code": None},
                         json.loads(result.stdout.splitlines()[-1])["result"])
        self.state.write_text(json.dumps({"fail": "pane get", "error_code": "server_unavailable"}))
        result = self.run_pane("--wait", "--", sys.executable, "-c",
                               "import os, signal; os.kill(os.getppid(), signal.SIGKILL)", code=1)
        self.assertNotIn('"closed": true', result.stdout)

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

    def test_workspace_selection_uses_checkout_and_pins_session(self) -> None:
        alias = self.root / "alias"
        alias.symlink_to(self.project, target_is_directory=True)
        self.state.write_text(json.dumps({
            "workspaces": [{"label": "maintenance", "workspace_id": "wrong"},
                           {"label": "maintenance", "workspace_id": "right"}],
            "panes": {"wrong": [{"cwd": str(self.root)}], "right": [{"cwd": str(alias)}]},
        }))
        self.environment.update(HERDR_ENV="1", HERDR_WORKSPACE_ID="unrelated",
                                EXTRA="secret ' with spaces")
        self.run_agent("reviewer", "--herdr-name", "review-123", "--herdr-session", "default",
                       "--workspace", "maintenance", "--tab", "PR review", "--env", "EXTRA")
        calls = self.commands()
        self.assertTrue(all(call[:2] == ["--session", "default"] for call in calls))
        create = next(call[2:] for call in calls if call[2:4] == ["tab", "create"])
        self.assertEqual(["tab", "create", "--workspace", "right", "--label", "PR review"], create[:6])
        self.assertIn("--no-focus", create)
        self.assertIn("EXTRA=secret ' with spaces", create)
        self.assertIn("AGENT_NAME=reviewer", create)
        self.assertEqual(["agent", "start", "review-123", "--kind", "pi", "--pane", "w9:p1",
                          "--", "--name", "reviewer"], calls[-1][2:])

    def test_new_workspace_and_caller_layout_never_reuse_occupied_panes(self) -> None:
        cases = [
            (["--herdr-session", "default", "--workspace", "maintenance", "--tab", "review"],
             ["agent list", "workspace list", "workspace create", "tab rename", "agent start"]),
            (["-s"], ["agent list", "pane split", "agent start"]),
            (["-t"], ["agent list", "tab create", "agent start"]),
        ]
        self.environment.update(HERDR_ENV="1", HERDR_PANE_ID="caller:p1", HERDR_WORKSPACE_ID="caller")
        for options, expected in cases:
            with self.subTest(options=options):
                self.calls.write_text("")
                self.run_agent("alice", *options, "--pane-title=--Dependency PRs",
                               "--startup-timeout", "60", "--", "--model", "example")
                calls = [call[2:] if call[0] == "--session" else call for call in self.commands()]
                self.assertEqual(expected[:-1] + ["pane rename", "agent start"],
                                 [" ".join(call[:2]) for call in calls])
                self.assertEqual(["pane", "rename", "w9:p1", "--Dependency PRs"], calls[-2])
                self.assertEqual(["--timeout", "60000", "--", "--name", "alice", "--model", "example"], calls[-1][-7:])
                if "-s" in options:
                    self.assertEqual(["--current", "--direction", "right"], calls[1][2:5])
                elif "--workspace" not in options:
                    self.assertEqual(["--workspace", "caller", "--label", "alice"], calls[1][2:6])
                else:
                    self.assertEqual(["tab", "rename", "w9:t1", "review"], calls[-3])

    def reuse_state(self) -> dict:
        self.environment.update(HERDR_ENV="1", HERDR_WORKSPACE_ID="w1")
        return {"agents": [{"name": "alice", "pane_id": "w1:p1"}],
                "tabs": [{"label": "review", "tab_id": "w1:t1"}],
                "panes": {"w1": [{"pane_id": "w1:p1", "tab_id": "w1:t1"}]}}

    def test_tab_reuse_selects_first_match_and_preserves_agent_unless_replacing(self) -> None:
        state = self.reuse_state()
        state["tabs"].append({"label": "review", "tab_id": "w1:t2"})
        state["panes"]["w1"].append({"pane_id": "w1:p2", "tab_id": "w1:t2"})
        self.state.write_text(json.dumps(state))
        for flag, name in (("--reuse-tab", "alice-2"), ("--reuse-pane", "alice")):
            with self.subTest(flag=flag):
                self.calls.write_text("")
                self.run_agent("alice", "-t", "review", flag)
                calls = self.commands()
                split = next(call for call in calls if call[:2] == ["pane", "split"])
                self.assertEqual("w1:p1", split[2])
                self.assertIn("--no-focus", split)
                self.assertIn("AGENT_NAME=alice", split)
                self.assertEqual(["agent", "start", name], calls[-1][:3])
                closes = [call for call in calls if call[:2] == ["pane", "close"]]
                self.assertEqual([["pane", "close", "w1:p1"]] if flag == "--reuse-pane" else [], closes)
                if closes:
                    self.assertLess(calls.index(split), calls.index(closes[0]))
                    self.assertEqual(closes[0], calls[-2])

    def test_replacement_refuses_unrelated_targets_and_failed_pane_setup(self) -> None:
        for problem in ("later matching tab", "other tab", "missing tab", "split failure", "rename failure"):
            with self.subTest(problem=problem):
                self.calls.write_text("")
                state = self.reuse_state()
                if problem == "later matching tab":
                    state["tabs"].append({"label": "review", "tab_id": "w1:t2"})
                    state["panes"]["w1"][0]["tab_id"] = "w1:t2"
                    state["panes"]["w1"].append({"pane_id": "w1:p2", "tab_id": "w1:t1"})
                elif problem == "other tab":
                    state["panes"]["w1"][0]["tab_id"] = "w1:t2"
                elif problem == "missing tab":
                    state["tabs"] = []
                else:
                    state["fail"] = "pane rename" if problem == "rename failure" else "pane split"
                self.state.write_text(json.dumps(state))
                self.run_agent("alice", "-t", "review", "--reuse-pane", "--pane-title", "Review", code=1)
                self.assertFalse(any(call[:2] in (["pane", "close"], ["agent", "start"],
                                                ["tab", "create"]) for call in self.commands()))

    def test_close_exact_live_name_and_dry_run(self) -> None:
        state = self.reuse_state()
        self.state.write_text(json.dumps(state))
        self.run_agent("alice", "--close", "--dry-run")
        self.assertEqual([], self.commands())
        self.run_agent("alice", "--close", "--herdr-session", "test")
        self.assertEqual([["--session", "test", "agent", "list"],
                          ["--session", "test", "pane", "close", "w1:p1"]], self.commands())
        for agents in ([], state["agents"] * 2):
            self.calls.write_text("")
            self.state.write_text(json.dumps({"agents": agents}))
            result = self.run_agent("alice", "--close", code=1 if agents else 0)
            if not agents:
                self.assertEqual({"name": "alice", "closed": False, "reason": "not_found"},
                                 json.loads(result.stdout)["result"])
            self.assertEqual([["agent", "list"]], self.commands())
        self.calls.write_text("")
        self.state.write_text(json.dumps({"fail": "agent list"}))
        self.run_agent("alice", "--close", code=1)
        self.assertEqual([["agent", "list"]], self.commands())
        self.calls.write_text("")
        for options in (("--close", "-t"), ("--reuse-pane",), ("--reuse-tab", "-s")):
            self.run_agent("alice", *options, code=2)
        self.assertEqual([], self.commands())

    def test_derived_live_name_avoids_collisions(self) -> None:
        self.state.write_text(json.dumps({"agents": [{"name": "auth-review"}, {"name": "auth-review-2"}]}))
        self.run_agent("Auth Review!", "--herdr-session", "default", "--workspace", "work")
        start = self.commands()[-1][2:]
        self.assertEqual(["agent", "start", "auth-review-3"], start[:3])
        self.assertEqual(["--name", "Auth Review!"], start[-2:])

    def test_workspace_preference_requires_matching_caller_in_inherited_session(self) -> None:
        state = {
            "workspaces": [{"label": "work", "workspace_id": name} for name in ("a", "b")],
            "panes": {name: [{"cwd": str(self.project)}] for name in ("a", "b")},
        }
        self.environment.update(HERDR_ENV="1", HERDR_WORKSPACE_ID="b")
        self.state.write_text(json.dumps(state))
        self.run_agent("alice", "-w", "work")
        create = next(call for call in self.commands() if call[:2] == ["tab", "create"])
        self.assertEqual(["--workspace", "b"], create[2:4])
        for caller, session in (("b", ["--herdr-session", "other"]), ("unrelated", [])):
            self.calls.write_text("")
            self.environment["HERDR_WORKSPACE_ID"] = caller
            self.run_agent("alice", "-w", "work", *session, code=1)
            self.assertFalse(any("create" in call for call in self.commands()))
        self.calls.write_text("")
        self.environment["HERDR_WORKSPACE_ID"] = "b"
        state["panes"]["b"][0]["cwd"] = str(self.root)
        self.state.write_text(json.dumps(state))
        self.run_agent("alice", "-w", "work")
        create = next(call for call in self.commands() if call[:2] == ["tab", "create"])
        self.assertEqual(["--workspace", "a"], create[2:4])

    def test_ambiguous_workspace_and_explicit_name_collision_fail_before_creation(self) -> None:
        ambiguous = {
            "workspaces": [{"label": "work", "workspace_id": name} for name in ("a", "b")],
            "panes": {name: [{"cwd": str(self.project)}] for name in ("a", "b")},
        }
        for state, message in ((ambiguous, "refusing to guess"),
                               ({"agents": [{"name": "alice"}]}, "already exists")):
            with self.subTest(state=state):
                self.calls.write_text("")
                self.state.write_text(json.dumps(state))
                result = self.run_agent("alice", "--herdr-name", "alice", "--herdr-session", "default",
                                        "--workspace", "work", code=1)
                self.assertIn(message, result.stderr)
                self.assertTrue(all(call[3] == "list" for call in self.commands()))

    def test_failed_launch_keeps_pane_without_retry_or_secret_disclosure(self) -> None:
        self.environment["EXTRA"] = "must-not-be-printed"
        for failure in ("agent start", "pane rename"):
            with self.subTest(failure=failure):
                self.calls.write_text("")
                self.state.write_text(json.dumps({"fail": failure}))
                result = self.run_agent("alice", "--herdr-session", "default", "--workspace", "work",
                                        "--pane-title", "Review", "--env", "EXTRA", code=1)
                self.assertIn("retained Herdr pane w9:p1", result.stderr)
                self.assertNotIn(self.environment["EXTRA"], result.stdout + result.stderr)
                calls = self.commands()
                self.assertEqual(1 if failure == "agent start" else 0,
                                 sum(call[2:4] == ["agent", "start"] for call in calls))
                self.assertFalse(any("close" in call for call in calls))

    def test_dry_run_never_executes_and_redacts_environment(self) -> None:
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
                    self.assertEqual("default", plan["herdr"]["session"])
                    self.assertEqual("work", plan["herdr"]["workspace_label"])
                    self.assertEqual("Review", plan["herdr"]["pane_title"])
                    self.assertEqual(60, plan["herdr"]["startup_timeout_seconds"])
                else:
                    self.assertIsNone(plan["herdr"])
        self.assertEqual([], self.commands())

    def test_invalid_routing_and_reserved_environment_fail_before_side_effects(self) -> None:
        for options in (["--workspace", "work"], ["--herdr-session", "default"],
                        ["--split", "down", "--workspace", "work"], ["--focus"],
                        ["--tab", " "], ["--pane-title", "Review"], ["--startup-timeout", "60"],
                        ["--herdr-session", "default", "--workspace", "work", "--pane-title", " "],
                        ["--herdr-session", "default", "--workspace", "work", "--startup-timeout", "0"],
                        ["--herdr-session", "default", "--workspace", "work", "--startup-timeout", "301"],
                        ["--herdr-session", "default", "--workspace", "work", "--startup-timeout", "slow"],
                        ["--herdr-name", "Bad", "--herdr-session", "default", "--workspace", "work"]):
            with self.subTest(options=options):
                self.run_agent("alice", *options, code=2)
        for variable in ("HERDR_PANE_ID=other", "AGENT_NAME=bob"):
            self.run_agent("alice", "--env", variable, code=1)
        self.assertEqual([], self.commands())


    def test_preset_expands_pi_launcher_and_rejects_other_kinds(self) -> None:
        fast = json.loads((ROOT / "ai/pi/launchers.json").read_text())["fast"]
        result = self.run_agent("alice", "--preset", "fast", "--dry-run", "--", "--no-session")
        plan = json.loads(result.stdout)
        self.assertEqual(
            [
                "pi",
                "--name",
                "alice",
                "--model",
                fast["model"],
                "--thinking",
                fast["thinking"],
                "--no-session",
            ],
            plan["argv"],
        )
        self.run_agent("bob", "-k", "claude", "--preset", "fast", "--dry-run", code=2)
        unknown = self.run_agent("alice", "--preset", "nonexistent", "--dry-run", code=1)
        self.assertIn("unknown Pi preset", unknown.stderr)

    def clear_harness_env(self) -> None:
        for key in ("PI_SESSION_ID", "PI_CODING_AGENT", "CLAUDE_CODE_SESSION_ID",
                    "CLAUDE_SESSION_ID", "CLAUDECODE", "CODEX_THREAD_ID"):
            self.environment.pop(key, None)

    def test_kind_auto_detects_herdr_pane_and_env_and_normalizes_skill_prompt(self) -> None:
        self.clear_harness_env()
        self.environment.update(HERDR_ENV="1", HERDR_WORKSPACE_ID="w1", HERDR_PANE_ID="w1:p1")
        for kind, expected_prompt in (
            ("pi", "/skill:backlog-implement BL-1"),
            ("claude", "/backlog-implement BL-1"),
            ("codex", "$backlog-implement BL-1"),
        ):
            with self.subTest(herdr_kind=kind):
                self.calls.write_text("")
                self.state.write_text(json.dumps({"current_pane": {"agent": kind}}))
                self.run_agent("bl-1", "-k", "auto", "-t", "-p", "/skill:backlog-implement BL-1")
                calls = self.commands()
                start = next(call for call in calls if call[:2] == ["agent", "start"])
                prompt = next(call for call in calls if call[:2] == ["agent", "prompt"])
                self.assertEqual(kind, start[start.index("--kind") + 1])
                self.assertEqual(expected_prompt, prompt[3])

        # Dry-run resolves from env without contacting Herdr, and enforces Pi-only presets.
        self.calls.write_text("")
        self.environment["CLAUDECODE"] = "1"
        plan = json.loads(self.run_agent(
            "bl-2", "-k", "auto", "-t", "-p", "/skill:backlog-implement BL-2", "--dry-run",
        ).stdout)
        self.assertEqual("claude", plan["argv"][0])
        self.assertEqual("/backlog-implement BL-2", plan["herdr"]["prompt"])
        self.assertEqual([], self.commands())
        preset_err = self.run_agent("bl-2", "-k", "auto", "--preset", "fast", "--dry-run", code=1)
        self.assertIn("--preset is only supported with -k pi", preset_err.stderr)

        self.clear_harness_env()
        undetected = self.run_agent("bl-3", "-k", "auto", "--dry-run", code=1)
        self.assertIn("Cannot detect caller agent kind", undetected.stderr)

    def test_wait_any_wakes_on_first_matching_agent_or_absent_or_timeout(self) -> None:
        self.environment.update(HERDR_ENV="1", HERDR_WORKSPACE_ID="w1")
        # Dry-run never contacts Herdr and deduplicates names.
        dry = json.loads(self.run_agent("--wait-any", "bl-1", "bl-2", "bl-1", "--timeout", "4m", "--dry-run").stdout)
        self.assertEqual(["bl-1", "bl-2"], dry["wait_any"])
        self.assertEqual(240, dry["timeout_seconds"])
        self.assertEqual(["blocked", "done", "idle", "error", "unknown"], dry["until"])
        self.assertEqual([], self.commands())

        # Wakes on the first poll where any watched agent hits blocked/done or disappears.
        self.state.write_text(json.dumps({
            "agent_lists": [
                [
                    {"name": "bl-1", "pane_id": "w1:p2", "tab_id": "w1:t2", "agent_status": "working", "focused": False},
                    {"name": "bl-2", "pane_id": "w1:p3", "tab_id": "w1:t3", "agent_status": "working", "focused": False},
                ],
                [
                    {"name": "bl-1", "pane_id": "w1:p2", "tab_id": "w1:t2", "agent_status": "working", "focused": False},
                    {"name": "bl-2", "pane_id": "w1:p3", "tab_id": "w1:t3", "agent_status": "blocked", "focused": True},
                ],
            ],
        }))
        woke = json.loads(self.run_agent("--wait-any", "bl-1", "bl-2", "--timeout", "5s").stdout)["result"]
        self.assertFalse(woke["timed_out"])
        self.assertEqual([("bl-2", "blocked", True)],
                         [(item["name"], item["event"], item["focused"]) for item in woke["matched"]])
        self.assertEqual("working", woke["agents"]["bl-1"]["agent_status"])

        # Absent watched agent wakes immediately even with a narrow --until filter.
        self.state.write_text(json.dumps({
            "agents": [{"name": "bl-1", "pane_id": "w1:p2", "agent_status": "working"}],
        }))
        gone = json.loads(self.run_agent("--wait-any", "bl-1", "bl-missing", "--until", "done").stdout)["result"]
        self.assertEqual([("bl-missing", "absent")], [(item["name"], item["event"]) for item in gone["matched"]])
        self.assertFalse(gone["agents"]["bl-missing"]["present"])

        # --until absent ignores active/settled/blocked states and wakes only when the agent disappears.
        self.state.write_text(json.dumps({
            "agent_lists": [
                [{"name": "bl-1", "pane_id": "w1:p2", "agent_status": "idle"}],
                [{"name": "bl-1", "pane_id": "w1:p2", "agent_status": "blocked"}],
                [],
            ],
        }))
        absent = json.loads(self.run_agent("--wait-any", "bl-1", "--until", "absent", "--timeout", "5s").stdout)["result"]
        self.assertFalse(absent["timed_out"])
        self.assertEqual([("bl-1", "absent")], [(item["name"], item["event"]) for item in absent["matched"]])

        # Timeout returns exit 0 by default, or exit 124 with --exit-on-timeout (for shell/until conditions).
        self.state.write_text(json.dumps({
            "agents": [{"name": "bl-1", "pane_id": "w1:p2", "agent_status": "working"}],
        }))
        timed = json.loads(self.run_agent("--wait-any", "bl-1", "--timeout", "0s").stdout)["result"]
        self.assertTrue(timed["timed_out"])
        self.assertEqual([], timed["matched"])
        self.assertEqual("working", timed["agents"]["bl-1"]["agent_status"])
        timed_err = json.loads(
            self.run_agent("--wait-any", "bl-1", "--timeout", "0s", "--exit-on-timeout", code=124).stdout
        )["result"]
        self.assertTrue(timed_err["timed_out"])

        # Validation rejects missing names, invalid flags, and --wait-any-only flags without --wait-any.
        for bad in (
            ("--wait-any",),
            ("--wait-any", "BadName"),
            ("--wait-any", "bl-1", "-t"),
            ("bl-1", "--timeout", "5s"),
            ("bl-1", "--until", "done"),
            ("bl-1", "--exit-on-timeout"),
        ):
            with self.subTest(bad=bad):
                self.run_agent(*bad, code=2)


class FakeHerdrCoreServer:
    """Minimal AF_UNIX JSON-RPC 2.0 server exercising agent's real socket transport."""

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


class HerdrCoreLauncherTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.project = self.root / "repo"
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
                        {
                            "id": "tb1",
                            "name": "main",
                            "terminals": [{"terminal": "t0", "pane": "p0"}],
                        },
                        {
                            "id": "tb2",
                            "name": "adopt",
                            "terminals": [{"terminal": "t1", "pane": "p1"}],
                        },
                    ],
                }],
            },
            "status": {"space": "sp1", "tab": "tb1", "focused_pane": "p0", "agent": "t0"},
        }))
        fake_app = self.root / "herdr-app"
        fake_app.write_text(f"#!{sys.executable}\n{FAKE_HERDR_APP}")
        fake_app.chmod(0o755)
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

    def run_agent(self, *args: str, code: int = 0) -> subprocess.CompletedProcess[str]:
        result = subprocess.run([str(LAUNCHER), "--cwd", str(self.project), *args],
                                env=self.environment, capture_output=True, text=True, timeout=15)
        self.assertEqual(code, result.returncode, result.stdout + result.stderr)
        return result

    def app_commands(self) -> list[list[str]]:
        return [json.loads(line) for line in self.app_calls.read_text().splitlines()] if self.app_calls.exists() else []

    def test_launch_list_status_wait_any_and_close_in_herdr_core(self) -> None:
        # Reject HC_* env overrides before contacting herdr-core.
        self.run_agent("bl-1", "-t", "-e", "HC_TERMINAL_ID=t9", code=1)
        self.assertEqual([], self.server.calls)

        # -k auto detects caller harness from herdr-core terminal.get and sends normalized prompt.
        launched = json.loads(self.run_agent(
            "bl-1", "-k", "auto", "-t", "bl-1", "-T", "BL-1: Fix",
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
        send_params = next(params for method, params in self.server.calls if method == "terminal.send")
        self.assertEqual("/skill:backlog-implement BL-1", send_params["text"])
        self.assertIn(["do", "tab.rename", '{"id": "tb2", "name": "bl-1"}'], self.app_commands())
        self.assertIn(["do", "pane.rename", '{"pane": "p1", "name": "BL-1: Fix"}'], self.app_commands())

        # Codex automatically gets --no-daemon under herdr-core.
        codex_plan = json.loads(self.run_agent("c1", "-k", "codex", "-t", "--dry-run").stdout)
        self.assertEqual(["codex", "--no-daemon"], codex_plan["argv"])
        self.assertEqual("herdr-core", codex_plan["herdr"]["runtime"])

        # --list and --status normalize herdr-core terminals and focus.
        listed = json.loads(self.run_agent("--list").stdout)["result"]["agents"]
        by_id = {item["terminal_id"]: item for item in listed}
        self.assertTrue(by_id["t0"]["focused"])
        self.assertFalse(by_id["t1"]["focused"])
        status = json.loads(self.run_agent("--status", "bl-1").stdout)["result"]["agent"]
        self.assertEqual("working", status["agent_status"])

        # --wait-any wakes on blocked/error/absent in herdr-core.
        self.server.list_sequences = [
            [self.server.terminals["t0"], {**self.server.terminals["t1"], "status": {"app": "pi", "state": "working"}}],
            [self.server.terminals["t0"], {**self.server.terminals["t1"], "status": {"app": "pi", "state": "error"}}],
        ]
        woke = json.loads(self.run_agent("--wait-any", "bl-1", "--timeout", "5s").stdout)["result"]
        self.assertFalse(woke["timed_out"])
        self.assertEqual([("bl-1", "error")], [(m["name"], m["event"]) for m in woke["matched"]])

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

    def test_close_on_done_reports_blocked_and_respects_focus_in_herdr_core(self) -> None:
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

    def test_pane_runs_literal_argv_and_waits_for_exit_in_herdr_core(self) -> None:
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
        # Reject HC_* env overrides before contacting herdr-core.
        rejected = subprocess.run(
            [str(PANE), "--cwd", str(self.project), "-e", "HC_TERMINAL_ID=t9", "--", "echo"],
            env=self.environment, capture_output=True, text=True, timeout=15,
        )
        self.assertEqual(1, rejected.returncode)
        self.assertEqual([], self.server.calls)

        result = subprocess.run(
            [str(PANE), "--cwd", str(self.project), "-s", "-e", "EXTRA", "--wait", "--close-on-exit", "--", *cmd],
            env=self.environment, capture_output=True, text=True, timeout=15,
        )
        self.assertEqual(7, result.returncode, result.stdout + result.stderr)
        self.assertEqual(
            {"arg": "literal $HOME ; 'quoted'", "extra": "secret ' $HOME"},
            json.loads(output.read_text()),
        )
        run_params = next(params for method, params in self.server.calls if method == "terminal.run")
        self.assertEqual({"herdr.space": "sp1", "herdr.tab": "tb1"}, run_params["labels"])
        self.assertTrue(run_params["rm"])
        self.assertFalse(run_params["keep"])


if __name__ == "__main__":
    unittest.main()

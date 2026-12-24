from __future__ import annotations

import http.server
import importlib.util
import json
import os
import socket
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
HOOK_PATH = ROOT / "ai/claude/permission-broker.py"


def load_hook_module():
    spec = importlib.util.spec_from_file_location("permission_broker", HOOK_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _MockBrokerServer:
    def __init__(self, handler_fn):
        self.requests: list[tuple[str, str | None, dict[str, Any]]] = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                auth = self.headers.get("Authorization")
                outer.requests.append((self.path, auth, body))
                status, response = handler_fn(self.path, auth, body)
                encoded = json.dumps(response).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, format, *args):
                return

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


class PermissionBrokerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = load_hook_module()
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)

    def test_unconfigured_passes_through_to_local_tui(self) -> None:
        env = {"AGENT_BROKER_CONFIG": str(Path(self.tmpdir.name) / "missing.json")}
        result = self.mod.handle_permission_request(
            {"tool_name": "Bash", "tool_input": {"command": "ls"}}, env
        )
        self.assertEqual({}, result)

    def test_http_active_passthrough_and_away_allow_from_config_file(self) -> None:
        allow_resp = {
            "hookSpecificOutput": {
                "hookEventName": "PermissionRequest",
                "decision": {"behavior": "allow"},
            }
        }
        responses = [(200, {}), (200, allow_resp)]

        def handle(_path, _auth, _body):
            return responses.pop(0)

        with _MockBrokerServer(handle) as mock:
            cfg_path = Path(self.tmpdir.name) / "config.json"
            cfg_path.write_text(
                json.dumps(
                    {
                        "url": f"http://127.0.0.1:{mock.port}",
                        "token": "tok-secret",
                        "machine": "work-a",
                    }
                ),
                encoding="utf-8",
            )
            env = {
                "AGENT_BROKER_CONFIG": str(cfg_path),
                "HC_TERMINAL_ID": "t7",
            }
            first = self.mod.handle_permission_request(
                {"tool_name": "Bash", "tool_input": {"command": "git status"}, "cwd": "/tmp/app"},
                env,
            )
            self.assertEqual({}, first)

            second = self.mod.handle_permission_request(
                {"tool_name": "Bash", "tool_input": {"command": "git push"}},
                env,
            )
            self.assertEqual(allow_resp, second)
            self.assertEqual("/v1/broker/approvals/claude", mock.requests[0][0])
            self.assertEqual("Bearer tok-secret", mock.requests[0][1])
            self.assertEqual("work-a", mock.requests[0][2]["machine"])
            self.assertEqual("t7", mock.requests[0][2]["pane_id"])

    def test_codex_source_routes_to_codex_endpoint_and_forwards_run(self) -> None:
        allow_resp = {
            "hookSpecificOutput": {
                "hookEventName": "PermissionRequest",
                "decision": {"behavior": "allow"},
            }
        }
        with _MockBrokerServer(lambda *_: (200, allow_resp)) as mock:
            env = {
                "AGENT_BROKER_CONFIG": str(Path(self.tmpdir.name) / "missing.json"),
                "AGENT_BROKER_URL": f"http://127.0.0.1:{mock.port}/v1/broker/approvals/claude",
                "AGENT_INBOX_TOKEN": "tok-secret",
                "HERDR_MACHINE": "work-a",
                "HERDR_RUN": "run-42",
            }
            out = self.mod.handle_permission_request(
                {"tool_name": "Bash", "tool_input": "git status"},
                env,
                source="codex",
            )
            self.assertEqual(allow_resp, out)
            path, _auth, body = mock.requests[0]
            self.assertEqual("/v1/broker/approvals/codex", path)
            self.assertEqual("codex", body["source"])
            self.assertEqual("codex", body["agent"])
            self.assertTrue(body["request_id"].startswith("xpr_"))
            self.assertEqual({"input": "git status"}, body["tool_input"])
            self.assertEqual("run-42", body["run"])

    def test_unreachable_broker_respects_fail_closed_setting(self) -> None:
        base_env = {
            "AGENT_BROKER_CONFIG": str(Path(self.tmpdir.name) / "missing.json"),
            "AGENT_INBOX_URL": "http://127.0.0.1:1",
            "AGENT_INBOX_TOKEN": "tok-secret",
        }
        fallback = self.mod.handle_permission_request(
            {"tool_name": "Bash", "tool_input": {"command": "echo hi"}},
            base_env,
        )
        self.assertEqual({}, fallback)

        strict = self.mod.handle_permission_request(
            {"tool_name": "Bash", "tool_input": {"command": "echo hi"}},
            {**base_env, "AGENT_BROKER_FAIL_CLOSED": "1"},
        )
        self.assertEqual("deny", strict["hookSpecificOutput"]["decision"]["behavior"])

    def test_herdr_doc_transport_round_trip(self) -> None:
        sock_path = Path(self.tmpdir.name) / "herdr.sock"
        docs: dict[str, Any] = {}
        stop = threading.Event()
        ready = threading.Event()

        def serve():
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as srv:
                srv.bind(str(sock_path))
                srv.listen(8)
                srv.settimeout(0.2)
                ready.set()
                while not stop.is_set():
                    try:
                        conn, _ = srv.accept()
                    except TimeoutError:
                        continue
                    with conn:
                        line = conn.recv(65536).decode("utf-8").splitlines()[0]
                        req = json.loads(line)
                        method = req["method"]
                        params = req["params"]
                        if method == "doc.set":
                            docs[params["name"]] = params["value"]
                            if params["name"].startswith("agent.broker.approval.req."):
                                rid = params["name"].removeprefix("agent.broker.approval.req.")
                                docs[f"agent.broker.approval.{rid}"] = {
                                    "status": "approved",
                                    "hook_output": {
                                        "hookSpecificOutput": {
                                            "hookEventName": "PermissionRequest",
                                            "decision": {"behavior": "allow"},
                                        }
                                    },
                                }
                            resp = {"jsonrpc": "2.0", "id": req["id"], "result": {"ok": True}}
                        else:
                            name = params["name"]
                            val = docs.get(name)
                            resp = {
                                "jsonrpc": "2.0",
                                "id": req["id"],
                                "result": {"name": name, "value": val} if val is not None else None,
                            }
                        conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        self.assertTrue(ready.wait(timeout=2))
        try:
            env = {
                "AGENT_BROKER_CONFIG": str(Path(self.tmpdir.name) / "missing.json"),
                "AGENT_BROKER_TRANSPORT": "herdr-doc",
                "HC_TERMINAL_SOCKET": str(sock_path),
                "HERDR_MACHINE": "vps-a",
            }
            out = self.mod.handle_permission_request(
                {"tool_name": "Write", "tool_input": {"file_path": "/tmp/a"}},
                env,
            )
            self.assertEqual("allow", out["hookSpecificOutput"]["decision"]["behavior"])
        finally:
            stop.set()
            thread.join(timeout=2)

    def test_defers_to_live_supervisor_parent_agent(self) -> None:
        sock_path = Path(self.tmpdir.name) / "herdr-parent.sock"
        stop = threading.Event()
        terminals = {
            "t4k": {"address": "t4k", "state": "live", "parent": "t21"},
            "t21": {"address": "t21", "state": "live", "parent": None, "status": {"state": "done"}},
        }

        def serve():
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as srv:
                srv.bind(str(sock_path))
                srv.listen(8)
                srv.settimeout(0.2)
                while not stop.is_set():
                    try:
                        conn, _ = srv.accept()
                    except TimeoutError:
                        continue
                    with conn:
                        line = conn.recv(65536).decode("utf-8").splitlines()[0]
                        req = json.loads(line)
                        result = terminals.get(req["params"].get("terminal"))
                        conn.sendall(
                            (json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}) + "\n").encode("utf-8")
                        )

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        try:
            with _MockBrokerServer(lambda *_: (200, {"hookSpecificOutput": {"decision": {"behavior": "allow"}}})) as mock:
                env = {
                    "AGENT_BROKER_CONFIG": str(Path(self.tmpdir.name) / "missing.json"),
                    "AGENT_INBOX_URL": f"http://127.0.0.1:{mock.port}",
                    "AGENT_INBOX_TOKEN": "tok-secret",
                    "HC_TERMINAL_ID": "t4k",
                    "HC_TERMINAL_SOCKET": str(sock_path),
                }
                result = self.mod.handle_permission_request(
                    {"tool_name": "Bash", "tool_input": {"command": "ls"}}, env
                )
                self.assertEqual({}, result)
                self.assertEqual([], mock.requests)
        finally:
            stop.set()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()

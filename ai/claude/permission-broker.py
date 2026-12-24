#!/usr/bin/env python3
"""Claude Code / Codex PermissionRequest hook bridging approvals to the agent broker.

When the operator is active at their desk, the broker returns `{}` immediately
so the CLI renders its native local TUI prompt. When away, the broker parks on
a content-bound Unharness approval and returns an exact `allow`/`deny`
`hookSpecificOutput` decision.

If no broker is configured on this machine (or `AGENT_BROKER_ENABLED=0`), the
hook prints `{}` immediately so local usage is unaffected.
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import socket
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_EXPIRES_SECONDS = 240
MIN_EXPIRES_SECONDS = 15
MAX_EXPIRES_SECONDS = 900
DEFAULT_CONFIG_PATH = Path.home() / ".config" / "agent-broker" / "config.json"
VALID_SOURCES = ("claude", "codex")


def make_deny(message: str) -> dict[str, Any]:
    return {
        "hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": {
                "behavior": "deny",
                "message": message,
            },
        }
    }


def parse_bool(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in {"1", "true", "yes", "on"}:
            return True
        if lowered in {"0", "false", "no", "off"}:
            return False
    return default


def clamp_expires(raw: Any) -> int:
    try:
        parsed = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_EXPIRES_SECONDS
    return max(MIN_EXPIRES_SECONDS, min(MAX_EXPIRES_SECONDS, parsed))


def normalize_source(raw: Any) -> str:
    value = str(raw or "").strip().lower()
    return value if value in VALID_SOURCES else "claude"


def normalize_broker_url(raw_url: str, source: str = "claude") -> str:
    trimmed = raw_url.strip().rstrip("/")
    if not trimmed:
        return ""
    effective_source = normalize_source(source)
    for known in VALID_SOURCES:
        suffix = f"/v1/broker/approvals/{known}"
        if trimmed.endswith(suffix):
            return f"{trimmed[:-len(suffix)]}/v1/broker/approvals/{effective_source}"
    return f"{trimmed}/v1/broker/approvals/{effective_source}"


def load_file_config(env: dict[str, str]) -> dict[str, Any]:
    raw_path = env.get("AGENT_BROKER_CONFIG", "").strip()
    path = Path(raw_path).expanduser() if raw_path else DEFAULT_CONFIG_PATH
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def resolve_config(env: dict[str, str], source: str | None = None) -> dict[str, Any]:
    file_cfg = load_file_config(env)
    effective_source = normalize_source(source or env.get("AGENT_BROKER_SOURCE"))
    enabled = parse_bool(
        env.get("AGENT_BROKER_ENABLED", file_cfg.get("enabled", True)),
        True,
    )
    raw_transport = (
        env.get("AGENT_BROKER_TRANSPORT")
        or str(file_cfg.get("transport") or "auto")
    ).strip().lower()
    if raw_transport not in {"auto", "http", "herdr-doc"}:
        raw_transport = "auto"

    raw_url = (
        env.get("AGENT_BROKER_URL")
        or env.get("AGENT_INBOX_URL")
        or str(file_cfg.get("url") or "")
    ).strip()
    token = (
        env.get("AGENT_INBOX_TOKEN")
        or env.get("AGENT_BROKER_TOKEN")
        or str(file_cfg.get("token") or "")
    ).strip()
    machine = (
        env.get("HERDR_MACHINE")
        or str(file_cfg.get("machine") or "")
        or socket.gethostname().split(".")[0]
    ).strip()
    pane_id = (env.get("HC_TERMINAL_ID") or env.get("HERDR_PANE_ID") or "").strip()
    run_label = (env.get("HERDR_RUN") or "").strip()
    agent = (env.get("HERDR_AGENT") or effective_source).strip() or effective_source
    expires_in = clamp_expires(
        env.get("AGENT_BROKER_EXPIRES_SECONDS") or file_cfg.get("expires_in_seconds")
    )
    fail_closed = parse_bool(
        env.get("AGENT_BROKER_FAIL_CLOSED", file_cfg.get("fail_closed", False)),
        False,
    )

    return {
        "source": effective_source,
        "enabled": enabled,
        "transport": raw_transport,
        "url": normalize_broker_url(raw_url, effective_source),
        "token": token,
        "machine": machine,
        "pane_id": pane_id,
        "run": run_label,
        "agent": agent,
        "expires_in_seconds": expires_in,
        "fail_closed": fail_closed,
    }


def resolve_herdr_core_socket(env: dict[str, str]) -> Path | None:
    explicit = env.get("HC_TERMINAL_SOCKET", "").strip()
    if explicit:
        candidate = Path(explicit).expanduser()
        if candidate.exists():
            return candidate

    session = (env.get("HC_SESSION") or "default").strip() or "default"
    runtime_dir = env.get("XDG_RUNTIME_DIR", "").strip()
    if runtime_dir:
        candidate = Path(runtime_dir) / "herdr-core" / f"{session}.sock"
        if candidate.exists():
            return candidate

    state_home = env.get("XDG_STATE_HOME", "").strip()
    base = Path(state_home) if state_home else (Path.home() / ".local" / "state")
    candidate = base / "herdr-core" / session / f"{session}.sock"
    if candidate.exists():
        return candidate
    return None


def herdr_rpc(sock_path: Path, method: str, params: dict[str, Any], timeout: float = 5.0) -> Any:
    req_id = f"cpr:{secrets.token_hex(6)}"
    frame = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}) + "\n"
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(timeout)
        conn.connect(str(sock_path))
        conn.sendall(frame.encode("utf-8"))
        buf = b""
        while b"\n" not in buf:
            chunk = conn.recv(65536)
            if not chunk:
                raise OSError("herdr-core closed connection before replying")
            buf += chunk
    line = buf.split(b"\n", 1)[0].decode("utf-8")
    resp = json.loads(line)
    if "error" in resp and resp["error"] is not None:
        raise RuntimeError(str(resp["error"]))
    return resp.get("result")


def run_http_broker(payload: dict[str, Any], cfg: dict[str, Any]) -> dict[str, Any]:
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        cfg["url"],
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {cfg['token']}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    timeout = min(cfg["expires_in_seconds"] + 15, 250)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
            parsed = json.loads(raw) if raw.strip() else {}
            if isinstance(parsed, dict):
                return parsed
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        if cfg["fail_closed"]:
            return make_deny(f"Approval broker unreachable (fail-closed): {type(exc).__name__}")
        return {}
    return make_deny("Malformed approval broker response (fail-closed)") if cfg["fail_closed"] else {}


def run_herdr_doc_broker(
    payload: dict[str, Any],
    cfg: dict[str, Any],
    env: dict[str, str],
) -> dict[str, Any]:
    sock_path = resolve_herdr_core_socket(env)
    if sock_path is None:
        if cfg["fail_closed"]:
            return make_deny("herdr-core socket unavailable for approval broker (fail-closed)")
        return {}

    request_id = payload["request_id"]
    req_key = f"agent.broker.approval.req.{request_id}"
    resp_key = f"agent.broker.approval.{request_id}"
    try:
        herdr_rpc(sock_path, "doc.set", {"name": req_key, "value": payload, "version": 0})
    except (OSError, RuntimeError, ValueError) as exc:
        if cfg["fail_closed"]:
            return make_deny(f"Failed to publish federated approval request: {exc}")
        return {}

    deadline = time.monotonic() + cfg["expires_in_seconds"]
    while time.monotonic() < deadline:
        try:
            doc = herdr_rpc(sock_path, "doc.get", {"name": resp_key})
        except (OSError, RuntimeError, ValueError):
            doc = None
        value = doc.get("value") if isinstance(doc, dict) else None
        if isinstance(value, dict):
            status = value.get("status")
            if status == "passthrough":
                return {}
            if status in {"approved", "denied", "expired", "cancelled"}:
                hook_output = value.get("hook_output")
                if isinstance(hook_output, dict):
                    return hook_output
                return make_deny("Malformed federated broker response (fail-closed)")
        time.sleep(0.5)

    try:
        herdr_rpc(
            sock_path,
            "doc.set",
            {"name": req_key, "value": {"action": "cancel", "reason": "hook_timeout"}, "version": 1},
        )
    except (OSError, RuntimeError, ValueError):
        pass
    return make_deny("Federated approval request timed out (fail-closed)")


LIVE_SUPERVISOR_STATES = {"working", "idle", "done", "blocked"}


def has_live_supervisor_parent(cfg: dict[str, Any], env: dict[str, str]) -> bool:
    pane_id = cfg.get("pane_id") or ""
    if not pane_id or parse_bool(env.get("AGENT_BROKER_IGNORE_PARENT"), False):
        return False
    sock_path = resolve_herdr_core_socket(env)
    if sock_path is None:
        return False
    try:
        self_term = herdr_rpc(sock_path, "terminal.get", {"terminal": pane_id}, timeout=1.0)
        parent_addr = (
            self_term.get("parent", "").strip()
            if isinstance(self_term, dict) and isinstance(self_term.get("parent"), str)
            else ""
        )
        if not parent_addr:
            return False
        parent = herdr_rpc(sock_path, "terminal.get", {"terminal": parent_addr}, timeout=1.0)
        if not isinstance(parent, dict) or parent.get("state") != "live":
            return False
        status = parent.get("status")
        parent_state = status.get("state") if isinstance(status, dict) else None
        return parent_state in LIVE_SUPERVISOR_STATES
    except (OSError, RuntimeError, ValueError):
        return False


def handle_permission_request(
    event: dict[str, Any],
    env: dict[str, str] | None = None,
    *,
    source: str | None = None,
) -> dict[str, Any]:
    effective_env = env if env is not None else dict(os.environ)
    cfg = resolve_config(effective_env, source=source)
    if not cfg["enabled"]:
        return {}
    if has_live_supervisor_parent(cfg, effective_env):
        return {}

    tool_name = str(event.get("tool_name") or "").strip()
    if not tool_name:
        if cfg["fail_closed"]:
            return make_deny("Invalid PermissionRequest payload: missing tool_name (fail-closed)")
        return {}

    raw_tool_input = event.get("tool_input")
    if isinstance(raw_tool_input, dict):
        tool_input = raw_tool_input
    elif raw_tool_input is None:
        tool_input = {}
    else:
        tool_input = {"input": raw_tool_input}

    prefix = "xpr" if cfg["source"] == "codex" else "cpr"
    request_id = f"{prefix}_{secrets.token_hex(8)}"
    payload: dict[str, Any] = {
        "request_id": request_id,
        "tool_name": tool_name[:128],
        "tool_input": tool_input,
        "machine": cfg["machine"],
        "agent": cfg["agent"],
        "expires_in_seconds": cfg["expires_in_seconds"],
    }
    if cfg["source"] != "claude":
        payload["source"] = cfg["source"]
    cwd = event.get("cwd")
    if isinstance(cwd, str) and cwd.strip():
        payload["cwd"] = cwd.strip()[:512]
    if cfg["pane_id"]:
        payload["pane_id"] = cfg["pane_id"]
    if cfg["run"]:
        payload["run"] = cfg["run"][:64]

    use_http = cfg["transport"] in {"auto", "http"} and bool(cfg["url"] and cfg["token"])
    if use_http:
        return run_http_broker(payload, cfg)
    if cfg["transport"] == "herdr-doc":
        return run_herdr_doc_broker(payload, cfg, effective_env)
    return {}


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--source", choices=VALID_SOURCES, default=None)
    args, _ = parser.parse_known_args(argv)
    try:
        raw = sys.stdin.read()
        event = json.loads(raw) if raw.strip() else {}
    except ValueError:
        print("{}")
        return
    if not isinstance(event, dict):
        print("{}")
        return
    result = handle_permission_request(event, source=args.source)
    print(json.dumps(result))


if __name__ == "__main__":
    main()

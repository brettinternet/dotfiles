"""Shared herdr-core client and herdr-app placement for the agent and pane launchers."""
from __future__ import annotations

import argparse
import itertools
import json
import os
import shutil
import socket
import subprocess
import time
import uuid
from pathlib import Path

_RPC_IDS = itertools.count(1)


class HerdrError(RuntimeError):
    def __init__(self, message: str, code: str | None = None, detail: str = ""):
        super().__init__(message)
        self.code = code
        self.detail = detail  # Herdr's own message; for matching only, never printed.


def _session_socket_path(session: str) -> Path:
    runtime_dir = (os.environ.get("XDG_RUNTIME_DIR") or "").strip()
    if runtime_dir:
        runtime_candidate = Path(runtime_dir) / "herdr-core" / f"{session}.sock"
        if runtime_candidate.exists():
            return runtime_candidate
    state_home = (os.environ.get("XDG_STATE_HOME") or "").strip() or str(Path.home() / ".local/state")
    state_candidate = Path(state_home) / "herdr-core" / session / f"{session}.sock"
    if state_candidate.exists() or not runtime_dir:
        return state_candidate
    return Path(runtime_dir) / "herdr-core" / f"{session}.sock"


def herdr_core_socket_path(session: str | None = None) -> Path | None:
    if session is not None:
        explicit = (os.environ.get("HC_SOCKET") or "").strip()
        if explicit and (os.environ.get("HC_SESSION") or "default").strip() == session:
            return Path(explicit)
        return _session_socket_path(session)
    explicit = (os.environ.get("HC_SOCKET") or os.environ.get("HC_TERMINAL_SOCKET") or "").strip()
    if explicit:
        return Path(explicit)
    if (os.environ.get("HC_TERMINAL_ID") or "").strip():
        active = (os.environ.get("HC_SESSION") or "default").strip()
        return _session_socket_path(active)
    return None


def herdr_core_client(args: argparse.Namespace):
    sock_path = herdr_core_socket_path(args.herdr_session)
    if sock_path is None:
        raise HerdrError("herdr-core socket is unavailable")

    def call(method: str, params: dict | None = None, *, timeout: float = 10.0) -> dict:
        req_id = f"herdr-launch:{method}:{next(_RPC_IDS)}"
        payload = json.dumps({
            "id": req_id,
            "jsonrpc": "2.0",
            "method": method,
            "params": params or {},
        }) + "\n"
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.settimeout(timeout)
                conn.connect(str(sock_path))
                conn.sendall(payload.encode("utf-8"))
                buf = b""
                while True:
                    while b"\n" in buf:
                        raw_line, buf = buf.split(b"\n", 1)
                        line = raw_line.decode("utf-8", errors="replace").strip()
                        if not line:
                            continue
                        message = json.loads(line)
                        if message.get("id") != req_id:
                            continue
                        if "error" in message and message["error"] is not None:
                            err = message["error"] if isinstance(message["error"], dict) else {}
                            data = err.get("data") if isinstance(err.get("data"), dict) else {}
                            kind = data.get("kind") or err.get("kind")
                            raise HerdrError(
                                f"herdr-core {method} failed ({kind or 'error'}); inspect Herdr before retrying",
                                code=str(kind) if kind else None,
                                detail=str(err.get("message", "")),
                            )
                        result = message.get("result")
                        if not isinstance(result, dict):
                            raise ValueError("herdr-core returned a malformed response")
                        return result
                    chunk = conn.recv(65536)
                    if not chunk:
                        raise HerdrError(f"herdr-core {method} closed connection before replying")
                    buf += chunk
        except HerdrError:
            raise
        except OSError as error:
            raise HerdrError(
                f"herdr-core {method} failed ({type(error).__name__}); inspect Herdr before retrying"
            ) from None

    return call


def herdr_app(*command: str) -> dict | None:
    if not shutil.which("herdr-app"):
        return None
    try:
        result = subprocess.run(
            ["herdr-app", *command], check=False, capture_output=True, text=True, timeout=2.0,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0 or not result.stdout.strip():
        return None
    try:
        parsed = json.loads(result.stdout)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) and "error" not in parsed else None


def herdr_app_index(app_ls: dict | None) -> tuple[dict[str, tuple[str, str, str]], dict[str, str]]:
    """Map terminal -> (space_id, tab_id, pane_id) and pane_id -> terminal."""
    by_terminal: dict[str, tuple[str, str, str]] = {}
    by_pane: dict[str, str] = {}
    if not app_ls or not isinstance(app_ls.get("spaces"), list):
        return by_terminal, by_pane
    for space in app_ls["spaces"]:
        if not isinstance(space, dict) or not isinstance(space.get("id"), str):
            continue
        space_id = space["id"]
        for tab in space.get("tabs") or ():
            if not isinstance(tab, dict) or not isinstance(tab.get("id"), str):
                continue
            tab_id = tab["id"]
            for item in tab.get("terminals") or ():
                if not isinstance(item, dict):
                    continue
                term_id = item.get("terminal")
                pane_id = item.get("pane")
                if isinstance(term_id, str) and term_id:
                    by_terminal[term_id] = (space_id, tab_id, pane_id if isinstance(pane_id, str) else "")
                if isinstance(pane_id, str) and pane_id and isinstance(term_id, str) and term_id:
                    by_pane[pane_id] = term_id
    return by_terminal, by_pane


def herdr_app_focused_terminal(app_ls: dict | None = None) -> str | None:
    status = herdr_app("status")
    if not status:
        return None
    focused_pane = status.get("focused_pane")
    if isinstance(focused_pane, str) and focused_pane:
        ls_data = app_ls if app_ls is not None else herdr_app("ls")
        _, by_pane = herdr_app_index(ls_data)
        if focused_pane in by_pane:
            return by_pane[focused_pane]
    agent_term = status.get("agent")
    return agent_term if isinstance(agent_term, str) and agent_term else None


def close_core_terminal(core, terminal_id: str, app_ls: dict | None = None) -> None:
    ls_data = app_ls if app_ls is not None else herdr_app("ls")
    locations, _ = herdr_app_index(ls_data)
    loc = locations.get(terminal_id)
    if loc and loc[2]:
        herdr_app("do", "pane.close", json.dumps({"pane": loc[2]}))
    for method in ("terminal.kill", "terminal.rm"):
        try:
            core(method, {"terminal": terminal_id})
        except HerdrError as error:
            if error.code not in ("not_found", "finished"):
                raise


def _terminal_where_names(labels: dict) -> tuple[str | None, str | None]:
    where = labels.get("where")
    where_space = where_tab = None
    if isinstance(where, str) and " / " in where:
        space_part, tab_part = where.split(" / ", 1)
        where_space = space_part or None
        where_tab = tab_part or None
    space_label = labels.get("herdr.space_name")
    tab_label = labels.get("herdr.tab_name")
    return (
        where_space or (space_label if isinstance(space_label, str) and space_label else None),
        where_tab or (tab_label if isinstance(tab_label, str) and tab_label else None),
    )


def _cwd_matches(candidate: Path, target: Path) -> bool:
    return candidate == target or target in candidate.parents


def resolve_core_placement(core, args: argparse.Namespace, live_terminals: list[dict],
                           app_ls: dict | None, replacement: dict | None = None) -> tuple[dict[str, str], bool, bool]:
    """Return (labels, created_space, created_tab) for herdr-core terminal.run."""
    locations, _ = herdr_app_index(app_ls)
    caller_id = os.environ.get("HC_TERMINAL_ID") if args.herdr_session is None else None
    caller_space = caller_tab = None
    if caller_id:
        caller_loc = locations.get(caller_id)
        if caller_loc:
            caller_space, caller_tab = caller_loc[0], caller_loc[1]
        if not caller_space or (args.split and not caller_tab):
            try:
                caller_term = core("terminal.get", {"terminal": caller_id})
                caller_labels = caller_term.get("labels") if isinstance(caller_term.get("labels"), dict) else {}
                caller_space = caller_space or caller_labels.get("herdr.space")
                caller_tab = caller_tab or caller_labels.get("herdr.tab")
            except HerdrError:
                pass

    if args.split:
        labels: dict[str, str] = {}
        if caller_space:
            labels["herdr.space"] = caller_space
        if caller_tab:
            labels["herdr.tab"] = caller_tab
        return labels, False, False

    space_id = caller_space
    created_space = False
    if args.workspace is not None:
        term_cwds: dict[str, Path] = {}
        for item in live_terminals:
            addr = item.get("address")
            if not isinstance(addr, str) or "/" in addr:
                continue
            raw_cwd = (item.get("foreground") or {}).get("cwd") or item.get("cwd")
            if isinstance(raw_cwd, str) and raw_cwd:
                try:
                    term_cwds[addr] = Path(raw_cwd).resolve()
                except OSError:
                    pass
        matches: list[str] = []
        if app_ls and isinstance(app_ls.get("spaces"), list):
            for space in app_ls["spaces"]:
                if not isinstance(space, dict) or space.get("name") != args.workspace:
                    continue
                sid = space.get("id")
                if not isinstance(sid, str) or space.get("machine") or "/" in sid:
                    continue
                matched_cwd = False
                for tab in space.get("tabs") or ():
                    for entry in (tab.get("terminals") or ()) if isinstance(tab, dict) else ():
                        t_addr = entry.get("terminal") if isinstance(entry, dict) else None
                        t_cwd = term_cwds.get(t_addr) if isinstance(t_addr, str) else None
                        if t_cwd is not None and _cwd_matches(t_cwd, args.cwd):
                            matched_cwd = True
                            break
                    if matched_cwd:
                        break
                if not matched_cwd and isinstance(space.get("folder"), str) and space["folder"]:
                    try:
                        matched_cwd = _cwd_matches(Path(space["folder"]).resolve(), args.cwd)
                    except OSError:
                        pass
                if matched_cwd:
                    matches.append(sid)
        else:
            seen_spaces: set[str] = set()
            for item in live_terminals:
                addr = item.get("address")
                if not isinstance(addr, str) or "/" in addr:
                    continue
                item_labels = item.get("labels") if isinstance(item.get("labels"), dict) else {}
                sid = item_labels.get("herdr.space")
                space_name, _ = _terminal_where_names(item_labels)
                t_cwd = term_cwds.get(addr)
                if (isinstance(sid, str) and sid and sid not in seen_spaces
                        and space_name == args.workspace
                        and t_cwd is not None and _cwd_matches(t_cwd, args.cwd)):
                    seen_spaces.add(sid)
                    matches.append(sid)
        if args.herdr_session is None and caller_space in matches:
            matches = [caller_space]
        if len(matches) > 1:
            raise ValueError("Multiple workspaces match label and checkout; refusing to guess")
        if matches:
            space_id = matches[0]
        else:
            space_id = f"sp{uuid.uuid4().hex}"
            created_space = True

    tab_id = None
    if space_id and not created_space and args.reuse_tab:
        if app_ls and isinstance(app_ls.get("spaces"), list):
            for space in app_ls["spaces"]:
                if isinstance(space, dict) and space.get("id") == space_id:
                    for tab in space.get("tabs") or ():
                        if isinstance(tab, dict) and tab.get("name") == args.tab and isinstance(tab.get("id"), str):
                            tab_id = tab["id"]
                            break
                    break
        else:
            for item in live_terminals:
                addr = item.get("address")
                if not isinstance(addr, str) or "/" in addr:
                    continue
                item_labels = item.get("labels") if isinstance(item.get("labels"), dict) else {}
                _, tab_name = _terminal_where_names(item_labels)
                if item_labels.get("herdr.space") == space_id and tab_name == args.tab:
                    candidate = item_labels.get("herdr.tab")
                    if isinstance(candidate, str) and candidate:
                        tab_id = candidate
                        break

    if replacement is not None:
        rep_addr = replacement["address"]
        rep_labels = replacement.get("labels") if isinstance(replacement.get("labels"), dict) else {}
        rep_loc = locations.get(rep_addr)
        rep_tab = (rep_loc[1] if rep_loc else None) or rep_labels.get("herdr.tab")
        if tab_id is None or rep_tab != tab_id:
            raise ValueError("Named agent is outside the selected tab; refusing to replace")

    labels = {}
    if space_id:
        labels["herdr.space"] = space_id
    if args.workspace is not None:
        labels["herdr.space_name"] = args.workspace
    if tab_id:
        labels["herdr.tab"] = tab_id
    if args.tab:
        labels["herdr.tab_name"] = args.tab
    return labels, created_space, tab_id is None


def apply_herdr_app_layout(address: str, args: argparse.Namespace, *,
                           created_space: bool, created_tab: bool) -> dict | None:
    if not (created_space or created_tab or args.pane_title is not None or args.focus):
        return None
    deadline = time.monotonic() + 1.5
    app_ls = None
    loc = None
    while True:
        app_ls = herdr_app("ls")
        if app_ls is None:
            return None
        locations, _ = herdr_app_index(app_ls)
        loc = locations.get(address)
        if loc is not None or time.monotonic() >= deadline:
            break
        time.sleep(0.05)
    if loc is None:
        return app_ls
    space_id, tab_id, pane_id = loc
    if created_space and args.workspace is not None and space_id:
        herdr_app("do", "space.rename", json.dumps({"id": space_id, "name": args.workspace}))
    if created_tab and args.tab and tab_id:
        herdr_app("do", "tab.rename", json.dumps({"id": tab_id, "name": args.tab}))
    if args.pane_title is not None and pane_id:
        herdr_app("do", "pane.rename", json.dumps({"pane": pane_id, "name": args.pane_title}))
    if args.focus and pane_id:
        herdr_app("do", "pane.focus", json.dumps({"pane": pane_id}))
    return app_ls

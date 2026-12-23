"""Shared Herdr and herdr-core client and placement for the agent and pane launchers."""
from __future__ import annotations

import argparse
import itertools
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

_RPC_IDS = itertools.count(1)


class HerdrError(RuntimeError):
    def __init__(self, message: str, code: str | None = None, detail: str = ""):
        super().__init__(message)
        self.code = code
        self.detail = detail  # Herdr's own message; for matching only, never printed.


def herdr_core_socket_path(session: str | None = None) -> Path | None:
    if session is not None:
        explicit = (os.environ.get("HC_SOCKET") or "").strip()
        if explicit and (os.environ.get("HC_SESSION") or "default").strip() == session:
            return Path(explicit)
        state_home = (os.environ.get("XDG_STATE_HOME") or "").strip() or str(Path.home() / ".local/state")
        return Path(state_home) / "herdr-core" / session / f"{session}.sock"
    explicit = (os.environ.get("HC_SOCKET") or os.environ.get("HC_TERMINAL_SOCKET") or "").strip()
    if explicit:
        return Path(explicit)
    if (os.environ.get("HC_TERMINAL_ID") or "").strip():
        active = (os.environ.get("HC_SESSION") or "default").strip()
        state_home = (os.environ.get("XDG_STATE_HOME") or "").strip() or str(Path.home() / ".local/state")
        return Path(state_home) / "herdr-core" / active / f"{active}.sock"
    return None


def detect_runtime(session: str | None) -> str | None:
    if os.environ.get("HERDR_ENV") == "1":
        return "herdr"
    if herdr_core_socket_path(None) is not None:
        return "herdr-core"
    if session is None:
        return None
    sock = herdr_core_socket_path(session)
    if sock is not None and sock.exists():
        return "herdr-core"
    if shutil.which("herdr"):
        return "herdr"
    if shutil.which("hc"):
        return "herdr-core"
    return "herdr"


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
            raw_cwd = (item.get("foreground") or {}).get("cwd") or item.get("cwd")
            if isinstance(addr, str) and isinstance(raw_cwd, str) and raw_cwd:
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
                if not isinstance(sid, str):
                    continue
                matched_cwd = False
                for tab in space.get("tabs") or ():
                    for entry in (tab.get("terminals") or ()) if isinstance(tab, dict) else ():
                        t_addr = entry.get("terminal") if isinstance(entry, dict) else None
                        if isinstance(t_addr, str) and term_cwds.get(t_addr) == args.cwd:
                            matched_cwd = True
                            break
                    if matched_cwd:
                        break
                if not matched_cwd and isinstance(space.get("folder"), str) and space["folder"]:
                    try:
                        matched_cwd = Path(space["folder"]).resolve() == args.cwd
                    except OSError:
                        pass
                if matched_cwd:
                    matches.append(sid)
        else:
            seen_spaces: set[str] = set()
            for item in live_terminals:
                item_labels = item.get("labels") if isinstance(item.get("labels"), dict) else {}
                sid = item_labels.get("herdr.space")
                if (isinstance(sid, str) and sid not in seen_spaces
                        and item_labels.get("herdr.space_name") == args.workspace
                        and term_cwds.get(item.get("address", "")) == args.cwd):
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
                item_labels = item.get("labels") if isinstance(item.get("labels"), dict) else {}
                if item_labels.get("herdr.space") == space_id and item_labels.get("herdr.tab_name") == args.tab:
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


def herdr_client(args: argparse.Namespace):
    prefix = ["herdr"]
    if args.herdr_session is not None:
        prefix += ["--session", args.herdr_session]

    def h(*command: str) -> dict:
        # Never echo argv or Herdr diagnostics: they can contain --env secrets.
        result = subprocess.run(
            [*prefix, *command], check=False, capture_output=True, text=True
        )
        if result.returncode:
            code, detail = None, ""
            try:
                error = json.loads(result.stderr).get("error", {})
                code, detail = error.get("code"), str(error.get("message", ""))
            except (ValueError, AttributeError):
                pass
            raise HerdrError(f"Herdr {' '.join(command[:2])} failed (exit {result.returncode}); inspect Herdr before retrying",
                             code=code, detail=detail)
        # Unlike layout operations, pane run acknowledges submission with no stdout.
        if command[:2] == ("pane", "run") and not result.stdout.strip():
            return {"result": {"pane_id": command[2], "submitted": True}}
        response = json.loads(result.stdout)
        if response.get("error") or not isinstance(response.get("result"), dict):
            raise ValueError("Herdr returned an unsuccessful or malformed response")
        return response

    return h


@contextmanager
def placed_pane(h, args: argparse.Namespace, variables: dict[str, str], *,
                replacement: str | None = None, tool: str = "agent"):
    creation = ["--cwd", str(args.cwd), "--focus" if args.focus else "--no-focus"]
    for key, value in variables.items():
        creation += ["--env", f"{key}={value}"]
    pane = None
    replaced_pane = None
    try:
        if args.split:
            created = h("pane", "split", "--current", "--direction", args.split, *creation)
            pane = created["result"]["pane"]["pane_id"]
        else:
            workspace = os.environ.get("HERDR_WORKSPACE_ID")
            if args.workspace is not None:
                matches = []
                for candidate in h("workspace", "list")["result"]["workspaces"]:
                    if candidate["label"] != args.workspace:
                        continue
                    candidate_id = candidate["workspace_id"]
                    panes = h("pane", "list", "--workspace", candidate_id)["result"]["panes"]
                    if any(p.get("cwd") and Path(p["cwd"]).resolve() == args.cwd for p in panes):
                        matches.append(candidate_id)
                # Caller IDs are meaningful only within the inherited session.
                if args.herdr_session is None and workspace in matches:
                    matches = [workspace]
                if len(matches) > 1:
                    raise ValueError("Multiple workspaces match label and checkout; refusing to guess")
                workspace = matches[0] if matches else None
            tab = None
            if workspace and args.reuse_tab:
                tabs = [item for item in h("tab", "list", "--workspace", workspace)["result"]["tabs"]
                        if item["label"] == args.tab]
                tab = tabs[0]["tab_id"] if tabs else None
            panes = h("pane", "list", "--workspace", workspace)["result"]["panes"] if tab else []
            tab_panes = [item for item in panes if item["tab_id"] == tab]
            if replacement is not None and not any(item["pane_id"] == replacement for item in tab_panes):
                raise ValueError("Named agent is outside the selected tab; refusing to replace")
            if tab:
                if not tab_panes:
                    raise ValueError("Matching tab has no panes; refusing to guess")
                target = replacement if replacement is not None else tab_panes[0]["pane_id"]
                created = h("pane", "split", target, "--direction", "right", *creation)
                pane = created["result"]["pane"]["pane_id"]
                if replacement is not None:
                    replaced_pane = target
            elif workspace:
                created = h("tab", "create", "--workspace", workspace, "--label", args.tab, *creation)
                pane = created["result"]["root_pane"]["pane_id"]
            else:
                created = h("workspace", "create", "--label", args.workspace, *creation)
                pane = created["result"]["root_pane"]["pane_id"]
                h("tab", "rename", created["result"]["tab"]["tab_id"], args.tab)
        if args.pane_title is not None:
            # Herdr joins every remaining word into the label, including a literal "--".
            h("pane", "rename", pane, args.pane_title)
        if replaced_pane is not None:
            h("pane", "close", replaced_pane)
        yield pane
    except BaseException:  # including Ctrl-C during the startup wait
        if pane:
            print(f"{tool}: retained Herdr pane {pane}; inspect it before retrying (session {args.herdr_session or 'inherited'})", file=sys.stderr)
        raise

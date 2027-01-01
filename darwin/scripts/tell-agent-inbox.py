#!/usr/bin/python3
"""Send Tell notifications directly to Agent Inbox (/v1/events) with full metadata.

Uses /usr/bin/python3 + /usr/bin/curl so it works regardless of PATH/mise and
supports TLS 1.3 with macOS native trust store without putting tokens or body on argv.

The endpoint comes from TELL_AGENT_INBOX_URL or ~/.config/tell/agent-inbox.url,
and the token from TELL_AGENT_INBOX_TOKEN or ~/.config/tell/agent-inbox.token.

Exit codes follow Tell's command delivery contract:
  0 -> accepted
  3 -> not_sent/no_match (missing endpoint or token -> triggers fallback cascade)
  1 -> failed/provider_failure (HTTP/network error -> triggers fallback if failed is enabled)
"""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import subprocess
import sys
from pathlib import Path

DEFAULT_URL_FILE = Path.home() / ".config" / "tell" / "agent-inbox.url"
DEFAULT_TOKEN_FILE = Path.home() / ".config" / "tell" / "agent-inbox.token"

TYPE_MAP = {
    "failure": ("alert", "high"),
    "warning": ("alert", "normal"),
    "success": ("completed", "normal"),
    "info": ("update", "normal"),
}

VALID_KINDS = {"update", "completed", "blocked", "question", "alert"}
VALID_URGENCIES = {"low", "normal", "high"}
IDEMPOTENCY_RE = re.compile(r"^[a-zA-Z0-9._:/-]{1,128}$")
HERDR_LABEL_RE = re.compile(r"^[a-zA-Z0-9._-]{1,64}$")
HERDR_PANE_RE = re.compile(r"^w[a-zA-Z0-9]{1,16}:p[a-zA-Z0-9]{1,16}$")
HERDR_TAB_RE = re.compile(r"^w[a-zA-Z0-9]{1,16}:t[a-zA-Z0-9]{1,16}$")
HERDR_WORKSPACE_RE = re.compile(r"^w[a-zA-Z0-9]{1,16}$")


def truncate(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return text[: max(1, limit - 1)].rstrip() + "…"


def read_setting(name: str, default_file: Path):
    """A value from the NAME environment variable, else from the file NAME_FILE names."""
    value = os.environ.get(name, "").strip()
    if value:
        return value
    path = Path(os.environ.get(f"{name}_FILE", str(default_file)))
    try:
        return path.read_text(encoding="utf-8").strip() or None
    except OSError:
        return None


def normalize_project(raw_project: str):
    cleaned = raw_project.strip().rstrip("/")
    if not cleaned:
        return None
    parts = [p for p in Path(cleaned).parts if p not in ("", "/")]
    if len(parts) >= 2:
        label = f"{parts[-2]}/{parts[-1]}"
    elif parts:
        label = parts[-1]
    else:
        label = cleaned
    return truncate(label, 120)


def collect_herdr_headers(cli_machine: str | None) -> list[tuple[str, str]]:
    headers: list[tuple[str, str]] = []
    machine = (cli_machine or os.environ.get("TELL_AGENT_INBOX_MACHINE", "")).strip()
    if machine and HERDR_LABEL_RE.match(machine):
        headers.append(("X-Herdr-Machine", machine))

    agent = (
        os.environ.get("TELL_AGENT_INBOX_AGENT")
        or os.environ.get("HERDR_AGENT_NAME")
        or ""
    ).strip()
    if agent and HERDR_LABEL_RE.match(agent):
        headers.append(("X-Herdr-Agent", agent))

    pane_id = (
        os.environ.get("TELL_ORIGIN_HERDR_PANE")
        or os.environ.get("HERDR_PANE_ID")
        or ""
    ).strip()
    if pane_id and HERDR_PANE_RE.match(pane_id):
        headers.append(("X-Herdr-Pane-Id", pane_id))

    tab_id = (
        os.environ.get("TELL_ORIGIN_HERDR_TAB")
        or os.environ.get("HERDR_TAB_ID")
        or ""
    ).strip()
    if tab_id and HERDR_TAB_RE.match(tab_id):
        headers.append(("X-Herdr-Tab-Id", tab_id))

    workspace_id = (
        os.environ.get("TELL_ORIGIN_HERDR_WORKSPACE")
        or os.environ.get("HERDR_WORKSPACE_ID")
        or ""
    ).strip()
    if workspace_id and HERDR_WORKSPACE_RE.match(workspace_id):
        headers.append(("X-Herdr-Workspace-Id", workspace_id))

    return headers


def post_json(
    url: str,
    token: str,
    payload: dict,
    extra_headers: list[tuple[str, str]] | None = None,
    resolve: str | None = None,
) -> int:
    body_bytes = json.dumps(payload).encode("utf-8")
    # Pass auth header over an inherited pipe fd (/dev/fd/N) so neither token
    # nor message body ever appears in process argv or on disk.
    read_fd, write_fd = os.pipe()
    try:
        safe_token = token.replace("\\", "\\\\").replace('"', '\\"')
        header_lines = [
            f'header = "Authorization: Bearer {safe_token}"',
            'header = "Content-Type: application/json"',
            'header = "User-Agent: tell-agent-inbox/2"',
        ]
        for k, v in extra_headers or []:
            safe_v = v.replace("\\", "\\\\").replace('"', '\\"')
            header_lines.append(f'header = "{k}: {safe_v}"')
        cfg = ("\n".join(header_lines) + "\n").encode("utf-8")
        os.write(write_fd, cfg)
        os.close(write_fd)
        write_fd = -1

        cmd = [
            "/usr/bin/curl",
            "-sS",
            "--max-time",
            "8",
            "-X",
            "POST",
            "-o",
            "/dev/null",
            "-w",
            "%{http_code}",
            "-K",
            f"/dev/fd/{read_fd}",
            "--data-binary",
            "@-",
        ]
        if resolve:
            cmd.extend(["--resolve", resolve])
        cmd.append(url)

        proc = subprocess.run(
            cmd,
            input=body_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            pass_fds=(read_fd,),
            timeout=9,
        )
        if proc.returncode != 0:
            return 1
        status = proc.stdout.decode("ascii", errors="ignore").strip()
        return 0 if status in ("200", "202") else 1
    except (OSError, subprocess.SubprocessError):
        return 1
    finally:
        if write_fd >= 0:
            os.close(write_fd)
        os.close(read_fd)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--machine", default=None)
    parser.add_argument("--resolve", default=None)
    ns, _ = parser.parse_known_args(argv)
    return ns


def main() -> int:
    args = parse_args(sys.argv[1:])
    token = read_setting("TELL_AGENT_INBOX_TOKEN", DEFAULT_TOKEN_FILE)
    url = read_setting("TELL_AGENT_INBOX_URL", DEFAULT_URL_FILE)
    if not token or not url:
        return 3

    body = sys.stdin.read().strip()
    title = os.environ.get("TELL_TITLE", "").strip()
    tell_type = os.environ.get("TELL_TYPE", "info").strip().lower()
    raw_project = os.environ.get("TELL_PROJECT", "").strip()
    tell_url = os.environ.get("TELL_URL", "").strip()

    default_kind, default_urgency = TYPE_MAP.get(tell_type, ("update", "normal"))
    kind = os.environ.get("TELL_KIND", "").strip().lower()
    if kind not in VALID_KINDS:
        kind = default_kind

    urgency = os.environ.get("TELL_URGENCY", "").strip().lower()
    if urgency not in VALID_URGENCIES:
        urgency = default_urgency

    # Tell appends TELL_URL as the last line of stdin when --url is passed.
    body_lines = body.splitlines()
    if tell_url and body_lines and body_lines[-1].strip() == tell_url:
        body_clean = "\n".join(body_lines[:-1]).strip()
    else:
        body_clean = body

    first_line = next((line.strip() for line in body_clean.splitlines() if line.strip()), "")
    if title and first_line and first_line.lower() != title.lower():
        summary = f"{title}: {first_line}"
    else:
        summary = first_line or title or "Tell notification"
    summary = truncate(summary, 300)

    detail_parts = []
    if body_clean and body_clean != summary:
        detail_parts.append(body_clean)
    meta = []
    host = (args.machine or socket.gethostname().split(".")[0]).strip()
    if host:
        meta.append(f"Host: {host}")
    if tell_type:
        meta.append(f"Type: {tell_type}")
    if raw_project:
        meta.append(f"Path: {raw_project}")
    if tell_url:
        meta.append(f"URL: {tell_url}")
    if meta:
        detail_parts.append("\n".join(meta))

    payload = {
        "kind": kind,
        "urgency": urgency,
        "summary": summary,
    }
    if detail_parts:
        payload["details"] = truncate("\n\n".join(detail_parts), 4096)

    project = normalize_project(raw_project)
    if project:
        payload["project"] = project

    idem = os.environ.get("TELL_IDEMPOTENCY_KEY", "").strip()
    if idem and IDEMPOTENCY_RE.match(idem):
        payload["idempotency_key"] = idem

    extra_headers = collect_herdr_headers(args.machine)
    resolve = (args.resolve or os.environ.get("TELL_AGENT_INBOX_RESOLVE", "")).strip() or None
    return post_json(url, token, payload, extra_headers, resolve=resolve)


if __name__ == "__main__":
    raise SystemExit(main())

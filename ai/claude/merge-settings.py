#!/usr/bin/env python3
"""Merge managed Claude preferences into mutable user settings."""
from __future__ import annotations

import json
import os
import sys
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import Any


def load_json_object(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise SystemExit(f"Claude settings must contain a JSON object: {path}")
    return data


def merge_unique_list(base: list[Any], overlay: list[Any]) -> list[Any]:
    merged = list(base)
    for item in overlay:
        if item not in merged:
            merged.append(item)
    return merged


def hook_commands(group: Any) -> set[str]:
    if not isinstance(group, Mapping):
        return set()
    hooks = group.get("hooks")
    if not isinstance(hooks, list):
        return set()
    return {
        hook["command"]
        for hook in hooks
        if isinstance(hook, Mapping) and isinstance(hook.get("command"), str)
    }


def merge_hook_groups(base: list[Any], overlay: list[Any]) -> list[Any]:
    merged = list(base)
    for preferred_group in overlay:
        if not isinstance(preferred_group, Mapping):
            if preferred_group not in merged:
                merged.append(preferred_group)
            continue
        preferred_matcher = preferred_group.get("matcher")
        preferred_cmds = hook_commands(preferred_group)
        replaced = False
        for index, existing in enumerate(merged):
            if existing == preferred_group:
                replaced = True
                break
            if (
                preferred_cmds
                and isinstance(existing, Mapping)
                and existing.get("matcher") == preferred_matcher
                and hook_commands(existing) == preferred_cmds
            ):
                merged[index] = preferred_group
                replaced = True
                break
        if not replaced:
            merged.append(preferred_group)
    return merged


def merge_settings(base: Mapping[str, Any], overlay: Mapping[str, Any]) -> dict[str, Any]:
    merged = deep_merge(base, overlay)
    base_perms = base.get("permissions")
    overlay_perms = overlay.get("permissions")
    if isinstance(base_perms, Mapping) and isinstance(overlay_perms, Mapping):
        for list_key in ("deny", "allow", "ask"):
            if isinstance(base_perms.get(list_key), list) and isinstance(
                overlay_perms.get(list_key), list
            ):
                merged["permissions"][list_key] = merge_unique_list(
                    base_perms[list_key], overlay_perms[list_key]
                )

    base_hooks = base.get("hooks")
    overlay_hooks = overlay.get("hooks")
    if isinstance(base_hooks, Mapping) and isinstance(overlay_hooks, Mapping):
        for event, preferred_groups in overlay_hooks.items():
            existing_groups = base_hooks.get(event)
            if isinstance(existing_groups, list) and isinstance(preferred_groups, list):
                merged["hooks"][event] = merge_hook_groups(
                    existing_groups, preferred_groups
                )
    return merged


def deep_merge(base: Mapping[str, Any], overlay: Mapping[str, Any]) -> dict[str, Any]:
    merged = dict(base)
    for key, value in overlay.items():
        base_value = merged.get(key)
        if isinstance(base_value, Mapping) and isinstance(value, Mapping):
            merged[key] = deep_merge(base_value, value)
        else:
            merged[key] = value
    return merged


def write_json_atomic(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", dir=path.parent, delete=False
    ) as handle:
        json.dump(data, handle, indent=2)
        handle.write("\n")
        temporary = Path(handle.name)
    if path.exists():
        os.chmod(temporary, path.stat().st_mode)
    temporary.replace(path)


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print("usage: merge-settings.py <preferred.json> <user.json>", file=sys.stderr)
        return 2

    preferred_path = Path(argv[1])
    user_path = Path(argv[2])
    if user_path.is_symlink():
        raise SystemExit(f"Refusing to modify linked Claude settings: {user_path}")
    if user_path.exists() and not user_path.is_file():
        raise SystemExit(f"Claude settings target is not a regular file: {user_path}")

    preferred = load_json_object(preferred_path)
    current = load_json_object(user_path) if user_path.exists() else {}
    write_json_atomic(user_path, merge_settings(current, preferred))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

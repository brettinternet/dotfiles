#!/usr/bin/env python3
"""Materialize a Pi profile from a common base plus an overlay."""
from __future__ import annotations

import json
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any


def load_json(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise SystemExit(f"merge-profile: {path} must contain a JSON object")
    return data


def deep_merge(base: Mapping[str, Any], overlay: Mapping[str, Any]) -> dict[str, Any]:
    merged = dict(base)
    for key, value in overlay.items():
        base_value = merged.get(key)
        if isinstance(base_value, Mapping) and isinstance(value, Mapping):
            merged[key] = deep_merge(base_value, value)
        else:
            merged[key] = value
    return merged


def expand_dotfiles(value: Any, dotfiles: Path) -> Any:
    if isinstance(value, str) and value.startswith("$DOTFILES/"):
        return str(dotfiles / value.removeprefix("$DOTFILES/"))
    if isinstance(value, list):
        return [expand_dotfiles(item, dotfiles) for item in value]
    if isinstance(value, Mapping):
        return {key: expand_dotfiles(item, dotfiles) for key, item in value.items()}
    return value


def main(argv: list[str]) -> int:
    if len(argv) != 8:
        print(
            "usage: merge-profile.py <common.json> <profile.json> "
            "<settings-output.json> <web-search-output.json> "
            "<title-output.jsonc> <progress-output.jsonc> <dotfiles>",
            file=sys.stderr,
        )
        return 2

    common_path = Path(argv[1])
    profile_path = Path(argv[2])
    settings_output_path = Path(argv[3])
    web_search_output_path = Path(argv[4])
    title_output_path = Path(argv[5])
    progress_output_path = Path(argv[6])
    dotfiles = Path(argv[7]).resolve()
    merged = expand_dotfiles(
        deep_merge(load_json(common_path), load_json(profile_path)), dotfiles
    )
    extra_extensions = merged.pop("extraExtensions", [])
    if not isinstance(extra_extensions, list) or any(
        not isinstance(item, str) or not item for item in extra_extensions
    ):
        raise SystemExit(
            f"merge-profile: extraExtensions in {profile_path} must be a list of strings"
        )
    if extra_extensions:
        base_extensions = merged.get("extensions", [])
        if not isinstance(base_extensions, list):
            raise SystemExit(
                f"merge-profile: extensions in {common_path} must be a list"
            )
        merged["extensions"] = [
            *base_extensions,
            *(item for item in extra_extensions if item not in base_extensions),
        ]
    web_search_config = merged.pop("webSearchConfig", {})
    title_config = merged.pop("titleConfig", {})
    progress_config = merged.pop("progressConfig", {})
    if not isinstance(web_search_config, dict):
        raise SystemExit(
            f"merge-profile: webSearchConfig in {profile_path} must be a JSON object"
        )
    if not isinstance(title_config, dict):
        raise SystemExit(
            f"merge-profile: titleConfig in {profile_path} must be a JSON object"
        )
    if not isinstance(progress_config, dict):
        raise SystemExit(
            f"merge-profile: progressConfig in {profile_path} must be a JSON object"
        )
    settings_output_path.write_text(
        json.dumps(merged, indent=2) + "\n", encoding="utf-8"
    )
    web_search_output_path.write_text(
        json.dumps(web_search_config, indent=2) + "\n", encoding="utf-8"
    )
    title_output_path.write_text(
        json.dumps(title_config, indent=2) + "\n", encoding="utf-8"
    )
    progress_output_path.write_text(
        json.dumps(progress_config, indent=2) + "\n", encoding="utf-8"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

#!/usr/bin/env python3

from __future__ import annotations

import argparse
import glob
import logging
import os
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent
VENDORED_PYYAML = REPO_ROOT / "dotbot" / "lib" / "pyyaml" / "lib"
if VENDORED_PYYAML.is_dir() and str(VENDORED_PYYAML) not in sys.path:
    sys.path.insert(0, str(VENDORED_PYYAML))

import yaml  # noqa: E402


def available_groups(repo_root: Path = REPO_ROOT) -> list[str]:
    groups: list[str] = []
    for path in sorted(repo_root.glob("*.yaml")):
        try:
            with path.open("r", encoding="utf-8") as stream:
                data = yaml.safe_load(stream)
        except yaml.YAMLError:
            continue
        if isinstance(data, list):
            groups.append(path.stem)
    return groups


def _has_glob_chars(pattern: str) -> bool:
    return any(ch in pattern for ch in "*?[")


def _default_target(link_name: str, path: str | None) -> str:
    if path:
        return path
    basename = os.path.basename(link_name.rstrip("/"))
    return basename.lstrip(".")


def _expand_glob_targets(
    repo_root: Path,
    dest_dir: Path,
    pattern: str,
    exclude_paths: list[str],
    prefix: str,
) -> list[Path]:
    full_pattern = str(repo_root / pattern)
    matches = set(glob.glob(full_pattern))
    for exclude in exclude_paths:
        matches.difference_update(glob.glob(str(repo_root / exclude)))

    candidates: list[Path] = []
    for match in sorted(matches):
        common_dir = os.path.commonpath(
            [os.path.dirname(full_pattern), os.path.dirname(match)]
        )
        rel_item = os.path.relpath(match, common_dir)
        candidates.append(dest_dir / f"{prefix}{rel_item}")
    return candidates


def _points_into_repo(link_path: Path, repo_root: Path) -> bool:
    if not link_path.is_symlink():
        return False
    raw_target = os.readlink(link_path)
    target_path = (
        Path(raw_target) if os.path.isabs(raw_target) else link_path.parent / raw_target
    )
    resolved_target = os.path.realpath(target_path)
    resolved_repo = os.path.realpath(repo_root)
    try:
        return os.path.commonpath([resolved_target, resolved_repo]) == resolved_repo
    except ValueError:
        return False


def collect_links(config_path: Path, repo_root: Path = REPO_ROOT) -> list[Path]:
    with config_path.open("r", encoding="utf-8") as stream:
        conf: Any = yaml.safe_load(stream)
    if not isinstance(conf, list):
        return []

    defaults: dict[str, Any] = {}
    targets: list[Path] = []
    for section in conf:
        if not isinstance(section, dict):
            continue
        if "defaults" in section and isinstance(section["defaults"], dict):
            link_defaults = section["defaults"].get("link")
            if isinstance(link_defaults, dict):
                defaults.update(link_defaults)
        if "link" not in section or not isinstance(section["link"], dict):
            continue

        for raw_dest, spec in section["link"].items():
            use_glob = bool(defaults.get("glob", False))
            exclude_paths: list[str] = list(defaults.get("exclude", []))
            prefix = str(defaults.get("prefix", ""))
            if isinstance(spec, dict):
                use_glob = bool(spec.get("glob", use_glob))
                exclude_paths = list(spec.get("exclude", exclude_paths))
                prefix = str(spec.get("prefix", prefix))
                source = _default_target(raw_dest, spec.get("path"))
            else:
                source = _default_target(raw_dest, spec if isinstance(spec, str) else None)

            dest = Path(os.path.expandvars(os.path.expanduser(raw_dest)))
            source = os.path.normpath(os.path.expandvars(os.path.expanduser(source)))
            if use_glob and _has_glob_chars(source):
                targets.extend(
                    _expand_glob_targets(repo_root, dest, source, exclude_paths, prefix)
                )
            else:
                targets.append(dest)
    return targets


def uninstall_groups(
    groups: list[str], *, repo_root: Path = REPO_ROOT, dry_run: bool = False
) -> int:
    valid = set(available_groups(repo_root))
    unknown = [g for g in groups if g not in valid]
    if unknown:
        logging.error(
            "Unknown dotfile group(s): %s. Available: %s",
            ", ".join(unknown),
            ", ".join(sorted(valid)),
        )
        return 1

    logging.info(
        "Removing links from %s.", ", ".join(f"{group}.yaml" for group in groups)
    )
    seen: set[Path] = set()
    for group in groups:
        for target in collect_links(repo_root / f"{group}.yaml", repo_root=repo_root):
            if target in seen:
                continue
            seen.add(target)
            logging.debug("Checking path: %s", target)
            if not target.is_symlink():
                continue
            if not _points_into_repo(target, repo_root):
                logging.info("Skipping external link: %s", target)
                continue
            if dry_run:
                logging.info("Would remove link: %s", target)
            else:
                logging.info("Removing link: %s", target)
                target.unlink()
    return 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Remove symlinks managed by dotbot group configs."
    )
    parser.add_argument(
        "-n",
        "--dry-run",
        action="store_true",
        help="Show links that would be removed without unlinking them.",
    )
    parser.add_argument(
        "groups",
        nargs="*",
        help="Dotfile groups to uninstall (defaults to DOTFILE_GROUPS env var).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s:%(message)s")
    args = parse_args(argv)
    if args.groups:
        raw_groups = args.groups
    else:
        env_groups = os.getenv("DOTFILE_GROUPS", "")
        raw_groups = [g.strip() for g in env_groups.split(",") if g.strip()]

    if not raw_groups:
        logging.warning(
            "No groups found. Set DOTFILE_GROUPS or pass group names to uninstall."
        )
        logging.info("Available DOTFILE_GROUPS: %s.", ", ".join(available_groups()))
        return 0

    return uninstall_groups(raw_groups, dry_run=args.dry_run)


if __name__ == "__main__":
    raise SystemExit(main())

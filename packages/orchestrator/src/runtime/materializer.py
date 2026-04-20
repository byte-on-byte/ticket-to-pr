from __future__ import annotations

import json
import shutil
from dataclasses import dataclass
from pathlib import Path

from .spec import RuntimeSpec


@dataclass(frozen=True)
class MaterializedRuntime:
    workspace_root: Path
    codex_home: Path
    artifacts_dir: Path
    prompt_path: Path
    config_path: Path


def materialize_runtime(
    *,
    spec: RuntimeSpec,
    workspace_root: Path,
    codex_home_template: Path,
) -> MaterializedRuntime:
    run_root = workspace_root / ".ttpr" / spec.id
    codex_home = run_root / "codex-home"
    artifacts_dir = run_root / "artifacts"

    workspace_root.mkdir(parents=True, exist_ok=True)
    codex_home.mkdir(parents=True, exist_ok=True)
    artifacts_dir.mkdir(parents=True, exist_ok=True)

    _copy_codex_template(codex_home_template, codex_home)
    _write_codex_config(codex_home / "config.toml", spec)
    _write_agents_md(workspace_root / "AGENTS.md", spec)
    _write_json(artifacts_dir / "runtime-spec.json", spec.to_payload())

    return MaterializedRuntime(
        workspace_root=workspace_root,
        codex_home=codex_home,
        artifacts_dir=artifacts_dir,
        prompt_path=artifacts_dir / "prompt.md",
        config_path=codex_home / "config.toml",
    )


def _copy_codex_template(source: Path, destination: Path) -> None:
    if not source.is_dir():
        return

    for child in source.iterdir():
        target = destination / child.name
        if child.is_dir():
            shutil.copytree(child, target, dirs_exist_ok=True)
        else:
            shutil.copy2(child, target)


def _write_codex_config(path: Path, spec: RuntimeSpec) -> None:
    plugin_names = [bundle.slug for bundle in spec.plugin_bundles]
    path.write_text(
        "[model]\n"
        f'name = "{spec.model}"\n\n'
        "[plugins]\n"
        f"enabled = {plugin_names!r}\n",
        encoding="utf-8",
    )


def _write_agents_md(path: Path, spec: RuntimeSpec) -> None:
    lines = ["# Run Instructions", "", "Mounted skills:"]
    lines.extend(f"- {bundle.slug}: {bundle.path}" for bundle in spec.skill_bundles)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _write_json(path: Path, payload: dict) -> None:
    path.write_text(
        json.dumps(payload, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )

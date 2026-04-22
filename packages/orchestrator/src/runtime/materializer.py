from __future__ import annotations

import json
import re
import shutil
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

try:
    import tomllib
except ModuleNotFoundError:  # pragma: no cover - Python < 3.11 compatibility for local test envs
    import toml as tomllib

from .spec import BundleRef, RuntimeSpec

_BARE_TOML_KEY = re.compile(r"^[A-Za-z0-9_-]+$")
_TEMPLATE_EXCLUDED_NAMES = {
    "skills",
    "tmp",
    "cache",
    "logs",
    "history",
    "sessions",
    "transcripts",
    "recordings",
}


@dataclass(frozen=True)
class MaterializedRuntime:
    workspace_root: Path
    run_root: Path
    codex_home: Path
    artifacts_dir: Path
    mounted_skills_dir: Path
    prompt_path: Path
    config_path: Path
    agents_path: Path
    runtime_spec_path: Path
    result_path: Path
    codex_jsonl_path: Path
    codex_stderr_path: Path

    def workspace_relative_path(self, path: Path) -> str:
        return path.relative_to(self.workspace_root).as_posix()


def materialize_runtime(
    *,
    spec: RuntimeSpec,
    workspace_root: Path,
    codex_home_template: Path,
    mcp_server_configs: dict[str, dict[str, Any]] | None = None,
) -> MaterializedRuntime:
    ttpr_root = workspace_root / ".ttpr"
    run_root = workspace_root / ".ttpr" / spec.id
    agents_path = workspace_root / "AGENTS.md"
    staging_root = ttpr_root / f"{spec.id}.staging-{uuid4().hex}"

    workspace_root.mkdir(parents=True, exist_ok=True)
    ttpr_root.mkdir(parents=True, exist_ok=True)

    staged = _materialize_run_root(
        run_root=staging_root,
        spec=spec,
        codex_home_template=codex_home_template,
        mcp_server_configs=mcp_server_configs,
        agents_path=staging_root / "AGENTS.md",
        agents_mounted_skills_dir=run_root / "codex-home" / "skills",
    )

    try:
        _commit_staged_runtime(
            staged_run_root=staging_root,
            final_run_root=run_root,
            staged_agents_path=staged.agents_path,
            final_agents_path=agents_path,
        )
    except Exception:
        if staging_root.exists():
            shutil.rmtree(staging_root)
        raise

    return MaterializedRuntime(
        workspace_root=workspace_root,
        run_root=run_root,
        codex_home=run_root / "codex-home",
        artifacts_dir=run_root / "artifacts",
        mounted_skills_dir=run_root / "codex-home" / "skills",
        prompt_path=run_root / "artifacts" / "prompt.md",
        config_path=run_root / "codex-home" / "config.toml",
        agents_path=agents_path,
        runtime_spec_path=run_root / "artifacts" / "runtime-spec.json",
        result_path=run_root / "artifacts" / "result.json",
        codex_jsonl_path=run_root / "artifacts" / "codex-output.jsonl",
        codex_stderr_path=run_root / "artifacts" / "codex-stderr.log",
    )


def _materialize_run_root(
    *,
    run_root: Path,
    spec: RuntimeSpec,
    codex_home_template: Path,
    mcp_server_configs: dict[str, dict[str, Any]] | None = None,
    agents_path: Path,
    agents_mounted_skills_dir: Path | None = None,
) -> MaterializedRuntime:
    codex_home = run_root / "codex-home"
    artifacts_dir = run_root / "artifacts"
    mounted_skills_dir = codex_home / "skills"
    config_path = codex_home / "config.toml"
    runtime_spec_path = artifacts_dir / "runtime-spec.json"

    if run_root.exists():
        shutil.rmtree(run_root)
    codex_home.mkdir(parents=True, exist_ok=True)
    artifacts_dir.mkdir(parents=True, exist_ok=True)

    _copy_codex_template(codex_home_template, codex_home)
    config = _build_codex_config(
        config_path=config_path,
        spec=spec,
        mcp_server_configs=mcp_server_configs,
    )
    _write_codex_config(config_path, config)
    _materialize_bundles(spec.skill_bundles, mounted_skills_dir)
    _write_agents_md(
        path=agents_path,
        skill_bundles=spec.skill_bundles,
        mounted_skills_dir=agents_mounted_skills_dir or mounted_skills_dir,
    )
    _write_json(runtime_spec_path, spec.to_payload())

    return MaterializedRuntime(
        workspace_root=run_root.parent.parent,
        run_root=run_root,
        codex_home=codex_home,
        artifacts_dir=artifacts_dir,
        mounted_skills_dir=mounted_skills_dir,
        prompt_path=artifacts_dir / "prompt.md",
        config_path=config_path,
        agents_path=agents_path,
        runtime_spec_path=runtime_spec_path,
        result_path=artifacts_dir / "result.json",
        codex_jsonl_path=artifacts_dir / "codex-output.jsonl",
        codex_stderr_path=artifacts_dir / "codex-stderr.log",
    )


def _commit_staged_runtime(
    *,
    staged_run_root: Path,
    final_run_root: Path,
    staged_agents_path: Path,
    final_agents_path: Path,
) -> None:
    backup_run_root = final_run_root.parent / f"{final_run_root.name}.backup-{uuid4().hex}"
    backup_agents_path = final_run_root.parent / f"{final_run_root.name}.agents.backup-{uuid4().hex}"
    moved_run_root = False
    moved_agents = False
    staged_run_root_committed = False
    committed_agents_path = final_run_root / staged_agents_path.relative_to(staged_run_root)

    try:
        if final_run_root.exists():
            final_run_root.replace(backup_run_root)
            moved_run_root = True
        if final_agents_path.exists():
            final_agents_path.replace(backup_agents_path)
            moved_agents = True

        staged_run_root.replace(final_run_root)
        staged_run_root_committed = True
        committed_agents_path.replace(final_agents_path)
    except Exception:
        if final_agents_path.exists():
            final_agents_path.unlink()
        if moved_agents and backup_agents_path.exists():
            backup_agents_path.replace(final_agents_path)
        if staged_run_root_committed and final_run_root.exists():
            shutil.rmtree(final_run_root)
        if moved_run_root and backup_run_root.exists():
            backup_run_root.replace(final_run_root)
        raise
    else:
        if backup_agents_path.exists():
            backup_agents_path.unlink()
        if backup_run_root.exists():
            shutil.rmtree(backup_run_root)


def _copy_codex_template(source: Path, destination: Path) -> None:
    if not source.is_dir():
        return

    for child in source.iterdir():
        if child.name in _TEMPLATE_EXCLUDED_NAMES:
            continue
        target = destination / child.name
        if child.is_dir():
            shutil.copytree(child, target, dirs_exist_ok=True)
        else:
            shutil.copy2(child, target)


def _build_codex_config(
    *,
    config_path: Path,
    spec: RuntimeSpec,
    mcp_server_configs: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    config = _load_codex_config(config_path)
    config["model"] = spec.model
    config.pop("model_reasoning_effort", None)

    if spec.mcp_servers:
        template_mcp_servers = config.get("mcp_servers")
        if template_mcp_servers is not None and not isinstance(template_mcp_servers, dict):
            raise ValueError("Codex config mcp_servers section must be a table")
        selected_mcp_servers: dict[str, Any] = {}
        for server_name in spec.mcp_servers:
            explicit_config = (mcp_server_configs or {}).get(server_name)
            if explicit_config is not None:
                if not isinstance(explicit_config, dict):
                    raise ValueError(f"Invalid MCP server config for requested server: {server_name}")
                selected_mcp_servers[server_name] = dict(explicit_config)
                continue

            if not isinstance(template_mcp_servers, dict) or server_name not in template_mcp_servers:
                raise ValueError(
                    f"Missing MCP server config for requested server: {server_name}"
                )
            if not isinstance(template_mcp_servers[server_name], dict):
                raise ValueError(f"Invalid MCP server config for requested server: {server_name}")
            selected_mcp_servers[server_name] = dict(template_mcp_servers[server_name])
        config["mcp_servers"] = selected_mcp_servers
    else:
        config.pop("mcp_servers", None)

    config.pop("plugins", None)

    return config


def _load_codex_config(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    loaded = tomllib.loads(path.read_text(encoding="utf-8"))
    if not isinstance(loaded, dict):
        raise ValueError("Codex config must parse to a table")
    return deepcopy(loaded)


def _write_codex_config(path: Path, config: dict[str, Any]) -> None:
    path.write_text(_dump_toml(config), encoding="utf-8")


def _materialize_bundles(bundles: list[BundleRef], destination_root: Path) -> None:
    destination_root.mkdir(parents=True, exist_ok=True)
    for bundle in bundles:
        source = bundle.path
        destination = destination_root / bundle.slug
        if destination.exists():
            shutil.rmtree(destination)
        if not source.is_dir():
            raise ValueError(f"Bundle path does not exist or is not a directory: {source}")
        shutil.copytree(source, destination)


def _write_agents_md(
    *,
    path: Path,
    skill_bundles: list[BundleRef],
    mounted_skills_dir: Path,
) -> None:
    lines = ["# Run Instructions", "", "Mounted skills:"]
    if skill_bundles:
        lines.extend(
            f"- {bundle.slug}: {mounted_skills_dir / bundle.slug}"
            for bundle in skill_bundles
        )
    else:
        lines.append("- none")

    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _write_json(path: Path, payload: dict[str, Any]) -> None:
    path.write_text(
        json.dumps(payload, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def _dump_toml(data: dict[str, Any]) -> str:
    lines: list[str] = []
    _write_toml_table(lines, [], data)
    return "\n".join(lines) + "\n"


def _write_toml_table(lines: list[str], path: list[str], table: dict[str, Any]) -> None:
    scalar_items = [(key, value) for key, value in table.items() if not isinstance(value, dict)]
    table_items = [(key, value) for key, value in table.items() if isinstance(value, dict)]

    if path:
        if lines:
            lines.append("")
        lines.append(f"[{'.'.join(_format_toml_key(part) for part in path)}]")

    for key, value in scalar_items:
        lines.append(f"{_format_toml_key(key)} = {_format_toml_value(value)}")

    for key, value in table_items:
        _write_toml_table(lines, [*path, key], value)


def _format_toml_key(key: str) -> str:
    if _BARE_TOML_KEY.match(key):
        return key
    return json.dumps(key)


def _format_toml_value(value: Any) -> str:
    if isinstance(value, str):
        return json.dumps(value)
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, list):
        return "[" + ", ".join(_format_toml_value(item) for item in value) + "]"
    raise ValueError(f"Unsupported TOML value: {value!r}")

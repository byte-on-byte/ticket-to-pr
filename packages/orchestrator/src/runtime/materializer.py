from __future__ import annotations

import json
import re
import shutil
import tomllib
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .spec import BundleRef, RuntimeSpec

_BARE_TOML_KEY = re.compile(r"^[A-Za-z0-9_-]+$")


@dataclass(frozen=True)
class MaterializedRuntime:
    workspace_root: Path
    codex_home: Path
    artifacts_dir: Path
    mounted_skills_dir: Path
    mounted_plugins_dir: Path
    prompt_path: Path
    config_path: Path
    agents_path: Path
    runtime_spec_path: Path


def materialize_runtime(
    *,
    spec: RuntimeSpec,
    workspace_root: Path,
    codex_home_template: Path,
) -> MaterializedRuntime:
    run_root = workspace_root / ".ttpr" / spec.id
    codex_home = run_root / "codex-home"
    artifacts_dir = run_root / "artifacts"
    mounted_skills_dir = codex_home / "skills"
    mounted_plugins_dir = codex_home / "plugins"
    config_path = codex_home / "config.toml"
    agents_path = workspace_root / "AGENTS.md"
    runtime_spec_path = artifacts_dir / "runtime-spec.json"

    workspace_root.mkdir(parents=True, exist_ok=True)
    if run_root.exists():
        shutil.rmtree(run_root)
    codex_home.mkdir(parents=True, exist_ok=True)
    artifacts_dir.mkdir(parents=True, exist_ok=True)

    _copy_codex_template(codex_home_template, codex_home)
    config = _build_codex_config(config_path=config_path, spec=spec)
    _write_codex_config(config_path, config)
    _materialize_bundles(spec.skill_bundles, mounted_skills_dir)
    _materialize_bundles(spec.plugin_bundles, mounted_plugins_dir)
    _write_agents_md(
        path=agents_path,
        skill_bundles=spec.skill_bundles,
        plugin_bundles=spec.plugin_bundles,
        mounted_skills_dir=mounted_skills_dir,
        mounted_plugins_dir=mounted_plugins_dir,
    )
    _write_json(runtime_spec_path, spec.to_payload())

    return MaterializedRuntime(
        workspace_root=workspace_root,
        codex_home=codex_home,
        artifacts_dir=artifacts_dir,
        mounted_skills_dir=mounted_skills_dir,
        mounted_plugins_dir=mounted_plugins_dir,
        prompt_path=artifacts_dir / "prompt.md",
        config_path=config_path,
        agents_path=agents_path,
        runtime_spec_path=runtime_spec_path,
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


def _build_codex_config(*, config_path: Path, spec: RuntimeSpec) -> dict[str, Any]:
    config = _load_codex_config(config_path)
    config["model"] = spec.model

    mcp_servers = config.get("mcp_servers")
    if spec.mcp_servers:
        if not isinstance(mcp_servers, dict):
            raise ValueError("Missing MCP server config for requested server: " + spec.mcp_servers[0])
        for server_name in spec.mcp_servers:
            if server_name not in mcp_servers:
                raise ValueError(
                    f"Missing MCP server config for requested server: {server_name}"
                )
            if not isinstance(mcp_servers[server_name], dict):
                raise ValueError(f"Invalid MCP server config for requested server: {server_name}")

    plugins = config.setdefault("plugins", {})
    if not isinstance(plugins, dict):
        raise ValueError("Codex config plugins section must be a table")
    for bundle in spec.plugin_bundles:
        plugin_config = plugins.get(bundle.slug, {})
        if plugin_config and not isinstance(plugin_config, dict):
            raise ValueError(f"Codex plugin config for {bundle.slug} must be a table")
        plugin_table = dict(plugin_config) if isinstance(plugin_config, dict) else {}
        plugin_table["enabled"] = True
        plugins[bundle.slug] = plugin_table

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
    plugin_bundles: list[BundleRef],
    mounted_skills_dir: Path,
    mounted_plugins_dir: Path,
) -> None:
    lines = ["# Run Instructions", "", "Mounted skills:"]
    if skill_bundles:
        lines.extend(
            f"- {bundle.slug}: {mounted_skills_dir / bundle.slug}"
            for bundle in skill_bundles
        )
    else:
        lines.append("- none")

    lines.extend(["", "Mounted plugins:"])
    if plugin_bundles:
        lines.extend(
            f"- {bundle.slug}: {mounted_plugins_dir / bundle.slug}"
            for bundle in plugin_bundles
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
    if isinstance(value, int | float):
        return str(value)
    if isinstance(value, list):
        return "[" + ", ".join(_format_toml_value(item) for item in value) + "]"
    raise ValueError(f"Unsupported TOML value: {value!r}")

import json
from pathlib import Path

import pytest

from src.runtime.materializer import materialize_runtime
from src.runtime.spec import BundleRef, RuntimeSpec

try:
    import tomllib
except ModuleNotFoundError:  # pragma: no cover - Python < 3.11 compatibility for local test envs
    import toml as tomllib


def test_materialize_runtime_merges_config_and_mounts_bundles(tmp_path: Path):
    skill_dir = tmp_path / "skill"
    workspace_root = tmp_path / "workspace"
    template_dir = tmp_path / "template"

    _write_bundle_file(skill_dir / "SKILL.md", "---\nname: using-superpowers\n---\n")
    _write_bundle_file(
        template_dir / "config.toml",
        'model = "gpt-5.4"\n'
        'model_reasoning_effort = "xhigh"\n\n'
        "[features]\n"
        "multi_agent = true\n\n"
        '[mcp_servers.figma]\n'
        'url = "https://mcp.figma.com/mcp"\n\n'
        '[mcp_servers.playwright]\n'
        'command = "npx"\n'
        'args = ["@playwright/mcp@latest"]\n',
    )

    spec = RuntimeSpec(
        id="11111111-1111-1111-1111-111111111111",
        tenant_id="acme",
        runtime_family="codex",
        environment_backend="local",
        model="gpt-5-codex",
        skill_bundles=[BundleRef(slug="using-superpowers", path=skill_dir, source="local")],
        mcp_servers=["playwright"],
        observability_policy={"captureJsonl": True},
    )

    result = materialize_runtime(
        spec=spec,
        workspace_root=workspace_root,
        codex_home_template=template_dir,
    )

    assert result.workspace_root == workspace_root
    assert result.run_root == workspace_root / ".ttpr" / spec.id
    assert result.codex_home == workspace_root / ".ttpr" / spec.id / "codex-home"
    assert result.artifacts_dir == workspace_root / ".ttpr" / spec.id / "artifacts"
    assert result.prompt_path == result.artifacts_dir / "prompt.md"
    assert result.config_path == result.codex_home / "config.toml"
    assert result.agents_path == workspace_root / "AGENTS.md"
    assert result.runtime_spec_path == result.artifacts_dir / "runtime-spec.json"
    assert result.result_path == result.artifacts_dir / "result.json"
    assert result.codex_jsonl_path == result.artifacts_dir / "codex-output.jsonl"
    assert result.codex_stderr_path == result.artifacts_dir / "codex-stderr.log"

    config = tomllib.loads(result.config_path.read_text(encoding="utf-8"))
    assert config["model"] == "gpt-5-codex"
    assert "model_reasoning_effort" not in config
    assert config["features"]["multi_agent"] is True
    assert config["mcp_servers"] == {
        "playwright": {
            "command": "npx",
            "args": ["@playwright/mcp@latest"],
        },
    }
    assert "plugins" not in config

    assert (result.codex_home / "skills" / "using-superpowers" / "SKILL.md").read_text(
        encoding="utf-8"
    ) == "---\nname: using-superpowers\n---\n"

    agents_text = result.agents_path.read_text(encoding="utf-8")
    assert "Mounted skills:" in agents_text
    assert "using-superpowers" in agents_text
    assert str(result.codex_home / "skills" / "using-superpowers") in agents_text
    assert ".staging-" not in agents_text
    assert json.loads(result.runtime_spec_path.read_text(encoding="utf-8")) == spec.to_payload()


def test_materialize_runtime_requires_requested_mcp_server_config(tmp_path: Path):
    skill_dir = tmp_path / "skill"
    template_dir = tmp_path / "template"

    _write_bundle_file(skill_dir / "SKILL.md", "---\nname: using-superpowers\n---\n")
    _write_bundle_file(template_dir / "config.toml", 'model = "gpt-5.4"\n')

    spec = RuntimeSpec(
        id="11111111-1111-1111-1111-111111111111",
        tenant_id="acme",
        runtime_family="codex",
        environment_backend="local",
        model="gpt-5-codex",
        skill_bundles=[BundleRef(slug="using-superpowers", path=skill_dir, source="local")],
        mcp_servers=["playwright"],
        observability_policy={"captureJsonl": True},
    )

    with pytest.raises(ValueError, match="Missing MCP server config for requested server: playwright"):
        materialize_runtime(
            spec=spec,
            workspace_root=tmp_path / "workspace",
            codex_home_template=template_dir,
        )


def test_materialize_runtime_uses_explicit_mcp_server_configs_when_template_missing(tmp_path: Path):
    workspace_root = tmp_path / "workspace"
    template_dir = tmp_path / "template"

    _write_bundle_file(template_dir / "config.toml", 'model = "gpt-5.4"\n')

    spec = RuntimeSpec(
        id="11111111-1111-1111-1111-111111111111",
        tenant_id="acme",
        runtime_family="codex",
        environment_backend="local",
        model="gpt-5-codex",
        skill_bundles=[],
        mcp_servers=["internal-docs"],
        observability_policy={"captureJsonl": True},
    )

    result = materialize_runtime(
        spec=spec,
        workspace_root=workspace_root,
        codex_home_template=template_dir,
        mcp_server_configs={
            "internal-docs": {
                "url": "https://docs.example.test/mcp",
                "headers": {"Authorization": "Bearer test-token"},
            }
        },
    )

    config = tomllib.loads(result.config_path.read_text(encoding="utf-8"))
    assert config["mcp_servers"] == {
        "internal-docs": {
            "url": "https://docs.example.test/mcp",
            "headers": {"Authorization": "Bearer test-token"},
        }
    }


def test_materialize_runtime_recreates_run_root_for_same_runtime_id(tmp_path: Path):
    skill_dir = tmp_path / "skill"
    workspace_root = tmp_path / "workspace"
    template_dir = tmp_path / "template"

    _write_bundle_file(skill_dir / "SKILL.md", "version-one\n")
    _write_bundle_file(
        template_dir / "config.toml",
        'model = "gpt-5.4"\n\n[mcp_servers.playwright]\nurl = "https://example.test/mcp"\n',
    )

    spec = RuntimeSpec(
        id="11111111-1111-1111-1111-111111111111",
        tenant_id="acme",
        runtime_family="codex",
        environment_backend="local",
        model="gpt-5-codex",
        skill_bundles=[BundleRef(slug="using-superpowers", path=skill_dir, source="local")],
        mcp_servers=["playwright"],
        observability_policy={"captureJsonl": True},
    )

    first = materialize_runtime(
        spec=spec,
        workspace_root=workspace_root,
        codex_home_template=template_dir,
    )
    stale_path = first.codex_home / "stale.txt"
    stale_path.write_text("stale\n", encoding="utf-8")
    _write_bundle_file(skill_dir / "SKILL.md", "version-two\n")

    second = materialize_runtime(
        spec=spec,
        workspace_root=workspace_root,
        codex_home_template=template_dir,
    )

    assert second.codex_home == first.codex_home
    assert not stale_path.exists()
    assert (second.codex_home / "skills" / "using-superpowers" / "SKILL.md").read_text(
        encoding="utf-8"
    ) == "version-two\n"


def test_materialize_runtime_preserves_previous_runtime_when_rematerialization_fails(
    tmp_path: Path,
):
    skill_dir = tmp_path / "skill"
    workspace_root = tmp_path / "workspace"
    template_dir = tmp_path / "template"

    _write_bundle_file(skill_dir / "SKILL.md", "version-one\n")
    _write_bundle_file(
        template_dir / "config.toml",
        'model = "gpt-5.4"\n\n[mcp_servers.playwright]\nurl = "https://example.test/mcp"\n',
    )

    spec = RuntimeSpec(
        id="11111111-1111-1111-1111-111111111111",
        tenant_id="acme",
        runtime_family="codex",
        environment_backend="local",
        model="gpt-5-codex",
        skill_bundles=[BundleRef(slug="using-superpowers", path=skill_dir, source="local")],
        mcp_servers=["playwright"],
        observability_policy={"captureJsonl": True},
    )

    first = materialize_runtime(
        spec=spec,
        workspace_root=workspace_root,
        codex_home_template=template_dir,
    )

    original_config = first.config_path.read_text(encoding="utf-8")
    original_skill = (first.codex_home / "skills" / "using-superpowers" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    original_runtime_spec = first.runtime_spec_path.read_text(encoding="utf-8")

    _write_bundle_file(template_dir / "config.toml", 'model = "gpt-5.4"\n')
    _write_bundle_file(skill_dir / "SKILL.md", "version-two\n")

    with pytest.raises(ValueError, match="Missing MCP server config for requested server: playwright"):
        materialize_runtime(
            spec=spec,
            workspace_root=workspace_root,
            codex_home_template=template_dir,
        )

    assert first.config_path.read_text(encoding="utf-8") == original_config
    assert (first.codex_home / "skills" / "using-superpowers" / "SKILL.md").read_text(
        encoding="utf-8"
    ) == original_skill
    assert first.runtime_spec_path.read_text(encoding="utf-8") == original_runtime_spec


def test_materialize_runtime_does_not_copy_unselected_template_skills(
    tmp_path: Path,
):
    skill_dir = tmp_path / "skill"
    workspace_root = tmp_path / "workspace"
    template_dir = tmp_path / "template"

    _write_bundle_file(skill_dir / "SKILL.md", "---\nname: using-superpowers\n---\n")
    _write_bundle_file(template_dir / "config.toml", 'model = "gpt-5.4"\n')
    _write_bundle_file(template_dir / "skills" / "unselected" / "SKILL.md", "template skill\n")

    spec = RuntimeSpec(
        id="11111111-1111-1111-1111-111111111111",
        tenant_id="acme",
        runtime_family="codex",
        environment_backend="local",
        model="gpt-5-codex",
        skill_bundles=[BundleRef(slug="using-superpowers", path=skill_dir, source="local")],
        mcp_servers=[],
        observability_policy={"captureJsonl": True},
    )

    result = materialize_runtime(
        spec=spec,
        workspace_root=workspace_root,
        codex_home_template=template_dir,
    )

    assert (result.codex_home / "skills" / "using-superpowers" / "SKILL.md").is_file()
    assert not (result.codex_home / "skills" / "unselected").exists()


def test_materialize_runtime_ignores_transient_template_state(tmp_path: Path):
    skill_dir = tmp_path / "skill"
    workspace_root = tmp_path / "workspace"
    template_dir = tmp_path / "template"

    _write_bundle_file(skill_dir / "SKILL.md", "---\nname: using-superpowers\n---\n")
    _write_bundle_file(template_dir / "config.toml", 'model = "gpt-5.4"\n')
    _write_bundle_file(template_dir / "tmp" / "arg0" / "wrapper", "local tmp wrapper\n")
    _write_bundle_file(template_dir / "cache" / "huge-file", "cache contents\n")

    spec = RuntimeSpec(
        id="11111111-1111-1111-1111-111111111111",
        tenant_id="acme",
        runtime_family="codex",
        environment_backend="local",
        model="gpt-5-codex",
        skill_bundles=[BundleRef(slug="using-superpowers", path=skill_dir, source="local")],
        mcp_servers=[],
        observability_policy={"captureJsonl": True},
    )

    result = materialize_runtime(
        spec=spec,
        workspace_root=workspace_root,
        codex_home_template=template_dir,
    )

    assert result.config_path.is_file()
    assert not (result.codex_home / "tmp").exists()
    assert not (result.codex_home / "cache").exists()


def _write_bundle_file(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")

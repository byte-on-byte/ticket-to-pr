import json
from pathlib import Path

import jsonschema
import pytest

from src.runtime.catalog import RuntimeCatalog
from src.runtime.resolver import DEFAULT_MODEL, DEFAULT_OBSERVABILITY_POLICY
from src.runtime.resolver import resolve_runtime_spec


def test_resolve_runtime_spec_for_codex_ssh_runtime(tmp_path: Path):
    skills_dir = tmp_path / "skills"
    plugins_dir = tmp_path / "plugins"
    skills_dir.mkdir()
    plugins_dir.mkdir()

    for slug in ("using-superpowers", "karpathy-guidelines"):
        skill_dir = skills_dir / slug
        skill_dir.mkdir()
        (skill_dir / "SKILL.md").write_text(
            f"---\nname: {slug}\ndescription: Required skill\n---\n",
            encoding="utf-8",
        )

    for slug in ("github", "playwright"):
        plugin_dir = plugins_dir / slug
        plugin_dir.mkdir()
        (plugin_dir / "plugin.json").write_text(
            f'{{"name":"{slug}"}}',
            encoding="utf-8",
        )

    catalog = RuntimeCatalog.from_paths(skills_dir=skills_dir, plugins_dir=plugins_dir)

    runtime_spec = resolve_runtime_spec(
        catalog=catalog,
        tenant_id="acme",
        profile={
            "runtimeProfileId": "11111111-1111-4111-8111-111111111111",
            "model": "gpt-5-codex",
            "skillBundles": ["using-superpowers", "karpathy-guidelines"],
            "pluginBundles": ["github", "playwright"],
            "mcpServers": ["playwright"],
        },
        environment={
            "backend": "ssh",
            "config": {"host": "builder.internal"},
        },
    )

    assert runtime_spec.runtime_family == "codex"
    assert runtime_spec.environment_backend == "ssh"
    assert runtime_spec.model == "gpt-5-codex"
    assert [bundle.slug for bundle in runtime_spec.skill_bundles] == [
        "using-superpowers",
        "karpathy-guidelines",
    ]
    assert [bundle.source for bundle in runtime_spec.skill_bundles] == [
        "filesystem",
        "filesystem",
    ]
    assert [bundle.slug for bundle in runtime_spec.plugin_bundles] == [
        "github",
        "playwright",
    ]
    assert [bundle.source for bundle in runtime_spec.plugin_bundles] == [
        "filesystem",
        "filesystem",
    ]
    assert runtime_spec.runtime_target == {"host": "builder.internal"}
    assert runtime_spec.mcp_servers == ["playwright"]
    assert runtime_spec.runtime_profile_id == "11111111-1111-4111-8111-111111111111"


def test_resolve_runtime_spec_defaults_model_and_observability_policy(tmp_path: Path):
    skills_dir = tmp_path / "skills"
    plugins_dir = tmp_path / "plugins"
    skills_dir.mkdir()
    plugins_dir.mkdir()
    skill_dir = skills_dir / "using-superpowers"
    skill_dir.mkdir()
    (skill_dir / "SKILL.md").write_text(
        "---\nname: using-superpowers\ndescription: Required skill\n---\n",
        encoding="utf-8",
    )

    catalog = RuntimeCatalog.from_paths(skills_dir=skills_dir, plugins_dir=plugins_dir)

    runtime_spec = resolve_runtime_spec(
        catalog=catalog,
        tenant_id="acme",
        profile={
            "skillBundles": ["using-superpowers"],
        },
        environment={
            "backend": "ssh",
            "config": {"host": "builder.internal"},
        },
    )

    assert runtime_spec.model == DEFAULT_MODEL
    assert runtime_spec.observability_policy == DEFAULT_OBSERVABILITY_POLICY
    assert runtime_spec.runtime_target == {"host": "builder.internal"}
    assert runtime_spec.mcp_servers == []


def test_runtime_catalog_ignores_invalid_skill_and_plugin_directories(tmp_path: Path):
    skills_dir = tmp_path / "skills"
    plugins_dir = tmp_path / "plugins"
    skills_dir.mkdir()
    plugins_dir.mkdir()

    valid_skill = skills_dir / "using-superpowers"
    valid_skill.mkdir()
    (valid_skill / "SKILL.md").write_text(
        "---\nname: using-superpowers\ndescription: Required skill\n---\n",
        encoding="utf-8",
    )

    invalid_skill = skills_dir / "notes"
    invalid_skill.mkdir()
    (invalid_skill / "README.md").write_text("not a skill", encoding="utf-8")

    valid_plugin = plugins_dir / "github"
    valid_plugin.mkdir()
    (valid_plugin / "plugin.json").write_text('{"name":"github"}', encoding="utf-8")

    malformed_plugin = plugins_dir / "broken-plugin"
    malformed_plugin.mkdir()
    (malformed_plugin / "plugin.json").write_text("{not-json", encoding="utf-8")

    invalid_plugin = plugins_dir / "scratch"
    invalid_plugin.mkdir()

    catalog = RuntimeCatalog.from_paths(skills_dir=skills_dir, plugins_dir=plugins_dir)

    assert list(catalog.skill_bundles) == ["using-superpowers"]
    assert list(catalog.plugin_bundles) == ["github"]


def test_runtime_catalog_rejects_unknown_bundles_and_file_roots(tmp_path: Path):
    skills_file = tmp_path / "skills.txt"
    skills_file.write_text("not a directory", encoding="utf-8")
    plugins_dir = tmp_path / "plugins"
    plugins_dir.mkdir()

    catalog = RuntimeCatalog.from_paths(skills_dir=skills_file, plugins_dir=plugins_dir)

    assert catalog.skill_bundles == {}
    with pytest.raises(ValueError, match="Unknown skill bundle: missing-skill"):
        catalog.resolve_skill_bundle("missing-skill")


def test_runtime_spec_serializes_to_schema_aligned_payload(tmp_path: Path):
    schema = json.loads(
        (
            Path(__file__).resolve().parents[2]
            / "shared"
            / "schemas"
            / "runtime-spec.json"
        ).read_text(encoding="utf-8")
    )

    skill_dir = tmp_path / "skills" / "using-superpowers"
    plugin_dir = tmp_path / "plugins" / "github"
    skill_dir.mkdir(parents=True)
    plugin_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: using-superpowers\ndescription: Required skill\n---\n",
        encoding="utf-8",
    )
    (plugin_dir / "plugin.json").write_text('{"name":"github"}', encoding="utf-8")

    catalog = RuntimeCatalog.from_paths(
        skills_dir=tmp_path / "skills",
        plugins_dir=tmp_path / "plugins",
    )
    runtime_spec = resolve_runtime_spec(
        catalog=catalog,
        tenant_id="acme",
        profile={
            "runtimeProfileId": "22222222-2222-4222-8222-222222222222",
            "model": "gpt-5-codex",
            "skillBundles": ["using-superpowers"],
            "pluginBundles": ["github"],
            "mcpServers": ["playwright"],
            "observabilityPolicy": {"workflowEvents": True, "workflowArtifacts": False},
        },
        environment={
            "backend": "ssh",
            "config": {"host": "builder.internal"},
        },
    )

    payload = runtime_spec.to_payload()

    assert payload == {
        "id": runtime_spec.id,
        "tenantId": "acme",
        "runtimeProfileId": "22222222-2222-4222-8222-222222222222",
        "runtimeFamily": "codex",
        "environmentBackend": "ssh",
        "model": "gpt-5-codex",
        "runtimeTarget": {"host": "builder.internal"},
        "skillBundles": ["using-superpowers"],
        "pluginBundles": ["github"],
        "mcpServers": ["playwright"],
        "observabilityPolicy": {
            "workflowEvents": True,
            "workflowArtifacts": False,
        },
    }
    jsonschema.validate(payload, schema)

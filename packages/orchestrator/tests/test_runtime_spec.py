from pathlib import Path

from src.runtime.catalog import RuntimeCatalog
from src.runtime.resolver import DEFAULT_MODEL, DEFAULT_OBSERVABILITY_POLICY
from src.runtime.resolver import resolve_runtime_spec


def test_resolve_runtime_spec_for_codex_ssh_runtime(tmp_path: Path):
    skills_dir = tmp_path / "skills"
    plugins_dir = tmp_path / "plugins"
    skills_dir.mkdir()
    plugins_dir.mkdir()

    for slug in ("using-superpowers", "karpathy-guidelines"):
        (skills_dir / slug).mkdir()

    for slug in ("github", "playwright"):
        (plugins_dir / slug).mkdir()

    catalog = RuntimeCatalog.from_paths(skills_dir=skills_dir, plugins_dir=plugins_dir)

    runtime_spec = resolve_runtime_spec(
        catalog=catalog,
        tenant_id="acme",
        profile={
            "model": "gpt-5-codex",
            "skillBundles": ["using-superpowers", "karpathy-guidelines"],
            "pluginBundles": ["github", "playwright"],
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


def test_resolve_runtime_spec_defaults_model_and_observability_policy(tmp_path: Path):
    skills_dir = tmp_path / "skills"
    plugins_dir = tmp_path / "plugins"
    skills_dir.mkdir()
    plugins_dir.mkdir()
    (skills_dir / "using-superpowers").mkdir()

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

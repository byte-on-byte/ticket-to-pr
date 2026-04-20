from pathlib import Path

from src.runtime.catalog import RuntimeCatalog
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
    assert [bundle.slug for bundle in runtime_spec.skill_bundles] == [
        "using-superpowers",
        "karpathy-guidelines",
    ]

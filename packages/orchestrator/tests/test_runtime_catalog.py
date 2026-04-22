from pathlib import Path

from src.runtime.catalog import RuntimeCatalog


def test_runtime_catalog_merges_multiple_codex_homes_with_managed_root_precedence(tmp_path: Path):
    managed_home = tmp_path / "managed"
    configured_home = tmp_path / "configured"
    managed_skill_dir = managed_home / "skills" / "karpathy-guidelines"
    configured_skill_dir = configured_home / "skills" / "using-superpowers"

    managed_skill_dir.mkdir(parents=True, exist_ok=True)
    configured_skill_dir.mkdir(parents=True, exist_ok=True)

    (managed_skill_dir / "SKILL.md").write_text(
        "---\nname: karpathy-guidelines\ndescription: Coding rules\n---\n",
        encoding="utf-8",
    )
    (configured_skill_dir / "SKILL.md").write_text(
        "---\nname: using-superpowers\ndescription: Required\n---\n",
        encoding="utf-8",
    )

    catalog = RuntimeCatalog.from_codex_homes([managed_home, configured_home])

    assert catalog.resolve_skill_bundle("karpathy-guidelines").path == managed_skill_dir
    assert catalog.resolve_skill_bundle("using-superpowers").path == configured_skill_dir

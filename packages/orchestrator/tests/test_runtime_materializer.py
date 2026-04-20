from pathlib import Path

from src.runtime.materializer import materialize_runtime
from src.runtime.spec import BundleRef, RuntimeSpec


def test_materialize_runtime_creates_isolated_codex_home(tmp_path: Path):
    spec = RuntimeSpec(
        id="11111111-1111-1111-1111-111111111111",
        tenant_id="acme",
        runtime_family="codex",
        environment_backend="local",
        model="gpt-5-codex",
        skill_bundles=[
            BundleRef(
                slug="using-superpowers",
                path=tmp_path / "skill",
                source="local",
            )
        ],
        plugin_bundles=[
            BundleRef(
                slug="github",
                path=tmp_path / "plugin",
                source="local",
            )
        ],
        observability_policy={"captureJsonl": True},
    )

    result = materialize_runtime(
        spec=spec,
        workspace_root=tmp_path / "workspace",
        codex_home_template=tmp_path / "template",
    )

    assert result.workspace_root == tmp_path / "workspace"
    assert result.codex_home == tmp_path / "workspace" / ".ttpr" / spec.id / "codex-home"
    assert result.artifacts_dir == tmp_path / "workspace" / ".ttpr" / spec.id / "artifacts"
    assert result.prompt_path == result.artifacts_dir / "prompt.md"
    assert result.config_path == result.codex_home / "config.toml"

    assert (result.codex_home / "config.toml").exists()
    assert (result.workspace_root / "AGENTS.md").exists()
    assert (result.artifacts_dir / "runtime-spec.json").exists()

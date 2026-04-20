from __future__ import annotations

from dataclasses import dataclass, field
import json
from pathlib import Path

from .spec import BundleRef


def _discover_bundle_refs(base_path: Path, *, kind: str) -> dict[str, BundleRef]:
    if not base_path.exists() or not base_path.is_dir():
        return {}

    return {
        entry.name: BundleRef(slug=entry.name, path=entry, source="filesystem")
        for entry in sorted(base_path.iterdir())
        if _is_valid_bundle(entry, kind=kind)
    }


def _is_valid_bundle(entry: Path, *, kind: str) -> bool:
    if not entry.is_dir():
        return False

    if kind == "skill":
        return _is_valid_skill_bundle(entry)

    if kind == "plugin":
        return _is_valid_plugin_bundle(entry)

    raise ValueError(f"Unknown bundle kind: {kind}")


def _is_valid_skill_bundle(entry: Path) -> bool:
    skill_file = entry / "SKILL.md"
    if not skill_file.is_file():
        return False

    content = skill_file.read_text(encoding="utf-8")
    return "name:" in content and "description:" in content


def _is_valid_plugin_bundle(entry: Path) -> bool:
    for marker_name in ("plugin.json", "package.json"):
        marker_file = entry / marker_name
        if not marker_file.is_file():
            continue

        try:
            payload = json.loads(marker_file.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue

        if isinstance(payload, dict) and payload.get("name"):
            return True

    return False


@dataclass(frozen=True)
class RuntimeCatalog:
    skill_bundles: dict[str, BundleRef] = field(default_factory=dict)
    plugin_bundles: dict[str, BundleRef] = field(default_factory=dict)

    @classmethod
    def from_paths(cls, skills_dir: Path, plugins_dir: Path) -> "RuntimeCatalog":
        return cls(
            skill_bundles=_discover_bundle_refs(Path(skills_dir), kind="skill"),
            plugin_bundles=_discover_bundle_refs(Path(plugins_dir), kind="plugin"),
        )

    @classmethod
    def from_codex_home(cls, codex_home: Path) -> "RuntimeCatalog":
        codex_home_path = Path(codex_home)
        return cls.from_paths(
            skills_dir=codex_home_path / "skills",
            plugins_dir=codex_home_path / "plugins",
        )

    def resolve_skill_bundle(self, slug: str) -> BundleRef:
        return self._resolve_bundle(self.skill_bundles, slug, "skill")

    def resolve_plugin_bundle(self, slug: str) -> BundleRef:
        return self._resolve_bundle(self.plugin_bundles, slug, "plugin")

    @staticmethod
    def _resolve_bundle(bundle_map: dict[str, BundleRef], slug: str, kind: str) -> BundleRef:
        bundle = bundle_map.get(slug)
        if bundle is None:
            raise ValueError(f"Unknown {kind} bundle: {slug}")
        return bundle

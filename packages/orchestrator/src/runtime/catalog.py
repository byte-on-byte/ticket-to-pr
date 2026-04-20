from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from .spec import BundleRef


def _discover_bundle_refs(base_path: Path) -> dict[str, BundleRef]:
    if not base_path.exists():
        return {}

    return {
        entry.name: BundleRef(slug=entry.name, path=entry, source="filesystem")
        for entry in sorted(base_path.iterdir())
        if entry.is_dir()
    }


@dataclass(frozen=True)
class RuntimeCatalog:
    skill_bundles: dict[str, BundleRef] = field(default_factory=dict)
    plugin_bundles: dict[str, BundleRef] = field(default_factory=dict)

    @classmethod
    def from_paths(cls, skills_dir: Path, plugins_dir: Path) -> "RuntimeCatalog":
        return cls(
            skill_bundles=_discover_bundle_refs(Path(skills_dir)),
            plugin_bundles=_discover_bundle_refs(Path(plugins_dir)),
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

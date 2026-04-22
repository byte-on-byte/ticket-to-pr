from __future__ import annotations

from dataclasses import dataclass, field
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

    raise ValueError(f"Unknown bundle kind: {kind}")


def _is_valid_skill_bundle(entry: Path) -> bool:
    skill_file = entry / "SKILL.md"
    if not skill_file.is_file():
        return False

    content = skill_file.read_text(encoding="utf-8")
    return "name:" in content and "description:" in content


@dataclass(frozen=True)
class RuntimeCatalog:
    skill_bundles: dict[str, BundleRef] = field(default_factory=dict)

    @classmethod
    def from_paths(cls, skills_dir: Path) -> "RuntimeCatalog":
        return cls(
            skill_bundles=_discover_bundle_refs(Path(skills_dir), kind="skill"),
        )

    @classmethod
    def from_codex_home(cls, codex_home: Path) -> "RuntimeCatalog":
        codex_home_path = Path(codex_home)
        return cls.from_paths(skills_dir=codex_home_path / "skills")

    @classmethod
    def from_codex_homes(cls, codex_homes: list[Path]) -> "RuntimeCatalog":
        skill_bundles: dict[str, BundleRef] = {}

        for codex_home in codex_homes:
            catalog = cls.from_codex_home(codex_home)
            for slug, bundle in catalog.skill_bundles.items():
                skill_bundles.setdefault(slug, bundle)

        return cls(skill_bundles=skill_bundles)

    def resolve_skill_bundle(self, slug: str) -> BundleRef:
        return self._resolve_bundle(self.skill_bundles, slug, "skill")

    @staticmethod
    def _resolve_bundle(bundle_map: dict[str, BundleRef], slug: str, kind: str) -> BundleRef:
        bundle = bundle_map.get(slug)
        if bundle is None:
            raise ValueError(f"Unknown {kind} bundle: {slug}")
        return bundle

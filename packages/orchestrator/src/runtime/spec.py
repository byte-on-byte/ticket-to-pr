from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class BundleRef:
    slug: str
    path: Path
    source: str


@dataclass(frozen=True)
class RuntimeSpec:
    id: str
    tenant_id: str
    runtime_family: str
    environment_backend: str
    model: str
    runtime_profile_id: str | None = None
    runtime_target: dict[str, Any] = field(default_factory=dict)
    skill_bundles: list[BundleRef] = field(default_factory=list)
    plugin_bundles: list[BundleRef] = field(default_factory=list)
    mcp_servers: list[str] = field(default_factory=list)
    observability_policy: dict[str, Any] = field(default_factory=dict)

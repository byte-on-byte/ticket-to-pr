from __future__ import annotations

from copy import deepcopy
from uuid import uuid4

from .catalog import RuntimeCatalog
from .spec import RuntimeSpec

DEFAULT_MODEL = "gpt-5-codex"
DEFAULT_OBSERVABILITY_POLICY = {
    "workflowEvents": True,
    "workflowArtifacts": True,
}


def resolve_runtime_spec(
    *,
    catalog: RuntimeCatalog,
    tenant_id: str,
    profile: dict,
    environment: dict,
) -> RuntimeSpec:
    skill_bundle_slugs = profile.get("skillBundles", [])
    plugin_bundle_slugs = profile.get("pluginBundles", [])

    return RuntimeSpec(
        id=str(uuid4()),
        tenant_id=tenant_id,
        runtime_profile_id=profile.get("runtimeProfileId") or profile.get("id"),
        runtime_family="codex",
        environment_backend=environment["backend"],
        model=profile.get("model", DEFAULT_MODEL),
        runtime_target=deepcopy(environment.get("config", {})),
        skill_bundles=[
            catalog.resolve_skill_bundle(slug)
            for slug in skill_bundle_slugs
        ],
        plugin_bundles=[
            catalog.resolve_plugin_bundle(slug)
            for slug in plugin_bundle_slugs
        ],
        mcp_servers=list(profile.get("mcpServers", [])),
        observability_policy=deepcopy(
            profile.get("observabilityPolicy", DEFAULT_OBSERVABILITY_POLICY)
        ),
    )

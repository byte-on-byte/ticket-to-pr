"""Load and render per-tenant environment profiles for agent prompts."""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.models import TenantEnvironmentProfile
from src.shared.logger import logger


async def load_environment_profiles(
    tenant_id: str,
    session: AsyncSession,
) -> dict[str, dict]:
    """Load active environment profiles for a tenant.

    Returns a dict keyed by profile_key (services, databases, cicd, etc.)
    with the JSONB content as the value.
    """
    result = await session.execute(
        select(TenantEnvironmentProfile)
        .where(
            TenantEnvironmentProfile.tenant_id == tenant_id,
            TenantEnvironmentProfile.is_active.is_(True),
        )
    )
    rows = result.scalars().all()

    profiles: dict[str, dict] = {}
    for row in rows:
        profiles[row.profile_key] = row.content

    logger.debug(
        "Loaded environment profiles",
        tenant_id=tenant_id,
        profile_keys=list(profiles.keys()),
    )
    return profiles


def render_environment_profiles_section(profiles: dict[str, dict]) -> str:
    """Render environment profiles as a markdown section for the agent prompt."""
    if not profiles:
        return ""

    renderers = {
        "services": _render_services,
        "databases": _render_databases,
        "cicd": _render_cicd,
        "deployment": _render_deployment,
        "debugging": _render_debugging,
    }

    parts = ["## Tenant Environment"]
    for key, content in profiles.items():
        renderer = renderers.get(key, _render_generic)
        rendered = renderer(key, content)
        if rendered:
            parts.append(rendered)

    if len(parts) == 1:
        return ""

    return "\n\n".join(parts)


def _render_services(key: str, content: dict) -> str:
    """Render services profile (APIs, microservices, etc.)."""
    lines = ["### Services"]
    for svc_name, svc_info in content.items():
        desc = svc_info if isinstance(svc_info, str) else svc_info.get("description", "")
        url = svc_info.get("url", "") if isinstance(svc_info, dict) else ""
        line = f"- **{svc_name}**: {desc}"
        if url:
            line += f" (`{url}`)"
        lines.append(line)
    return "\n".join(lines)


def _render_databases(key: str, content: dict) -> str:
    """Render databases profile."""
    lines = ["### Databases"]
    for db_name, db_info in content.items():
        if isinstance(db_info, str):
            lines.append(f"- **{db_name}**: {db_info}")
        else:
            engine = db_info.get("engine", "")
            desc = db_info.get("description", "")
            conn_hint = db_info.get("connection_hint", "")
            line = f"- **{db_name}** ({engine}): {desc}"
            if conn_hint:
                line += f" — connect via `{conn_hint}`"
            lines.append(line)
    return "\n".join(lines)


def _render_cicd(key: str, content: dict) -> str:
    """Render CI/CD profile."""
    lines = ["### CI/CD"]
    provider = content.get("provider", "")
    if provider:
        lines.append(f"- **Provider:** {provider}")
    pipeline_file = content.get("pipeline_file", "")
    if pipeline_file:
        lines.append(f"- **Pipeline file:** `{pipeline_file}`")
    checks = content.get("required_checks", [])
    if checks:
        lines.append(f"- **Required checks:** {', '.join(checks)}")
    notes = content.get("notes", "")
    if notes:
        lines.append(f"- **Notes:** {notes}")
    return "\n".join(lines)


def _render_deployment(key: str, content: dict) -> str:
    """Render deployment profile."""
    lines = ["### Deployment"]
    for env_name, env_info in content.items():
        if isinstance(env_info, str):
            lines.append(f"- **{env_name}**: {env_info}")
        else:
            desc = env_info.get("description", "")
            url = env_info.get("url", "")
            line = f"- **{env_name}**: {desc}"
            if url:
                line += f" (`{url}`)"
            lines.append(line)
    return "\n".join(lines)


def _render_debugging(key: str, content: dict) -> str:
    """Render debugging procedures."""
    lines = ["### Debugging Procedures"]
    procedures = content.get("procedures", [])
    if isinstance(procedures, list):
        for proc in procedures:
            if isinstance(proc, str):
                lines.append(f"- {proc}")
            else:
                name = proc.get("name", "")
                steps = proc.get("steps", "")
                lines.append(f"- **{name}**: {steps}")
    log_locations = content.get("log_locations", {})
    if log_locations:
        lines.append("\n**Log locations:**")
        for name, path in log_locations.items():
            lines.append(f"- {name}: `{path}`")
    return "\n".join(lines)


def _render_generic(key: str, content: dict) -> str:
    """Fallback renderer for unknown profile keys."""
    lines = [f"### {key.replace('_', ' ').title()}"]
    for k, v in content.items():
        lines.append(f"- **{k}**: {v}")
    return "\n".join(lines)

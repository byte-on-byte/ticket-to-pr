"""Store and retrieve successful resolution patterns for agent learning."""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.db.models import AgentMemory
from src.shared.logger import logger


async def store_memory(
    session: AsyncSession,
    *,
    tenant_id: str,
    repo_full_name: str,
    ticket_id: str,
    session_id: str | None = None,
    classification: str,
    summary: str,
    keywords: list[str],
    resolution_type: str,
    files_changed: list[str] | None = None,
    pr_url: str | None = None,
    quality_score: float | None = None,
    metadata: dict | None = None,
) -> str | None:
    """Store a resolution memory after a successful agent run.

    Only stores for successful outcomes that teach the agent something reusable.
    Returns the memory ID or None if skipped.
    """
    if resolution_type not in ("pr_created", "resolved", "answered"):
        logger.debug("Skipping memory storage for non-success outcome", resolution_type=resolution_type)
        return None

    if not summary or not keywords:
        logger.debug("Skipping memory storage — missing summary or keywords")
        return None

    memory = AgentMemory(
        tenant_id=tenant_id,
        repo_full_name=repo_full_name,
        ticket_id=ticket_id,
        session_id=session_id,
        classification=classification,
        summary=summary,
        keywords=keywords,
        resolution_type=resolution_type,
        files_changed=files_changed or [],
        pr_url=pr_url,
        quality_score=quality_score,
        memory_metadata=metadata,
        created_at=datetime.now(timezone.utc),
    )
    session.add(memory)
    await session.flush()

    memory_id = str(memory.id)

    # Enforce per-repo limit
    await enforce_memory_limit(session, tenant_id, repo_full_name)

    logger.info(
        "Stored agent memory",
        memory_id=memory_id,
        tenant_id=tenant_id,
        repo=repo_full_name,
        resolution_type=resolution_type,
    )
    return memory_id


async def search_memories(
    session: AsyncSession,
    *,
    tenant_id: str,
    repo_full_name: str,
    query_keywords: list[str],
    query_text: str = "",
    limit: int | None = None,
) -> list[dict]:
    """Search for relevant past resolutions using keyword overlap + recency.

    Uses PostgreSQL ARRAY overlap operator (&&) on keywords column,
    with ILIKE fallback on summary. Results ranked by keyword overlap
    count and recency decay.
    """
    if limit is None:
        limit = settings.memory_retrieval_limit

    if not query_keywords and not query_text:
        return []

    # Build query: keyword overlap + optional text match
    stmt = (
        select(AgentMemory)
        .where(
            AgentMemory.tenant_id == tenant_id,
            AgentMemory.repo_full_name == repo_full_name,
        )
    )

    if query_keywords:
        # Filter to memories with at least one keyword overlap
        stmt = stmt.where(AgentMemory.keywords.overlap(query_keywords))

    results = await session.execute(stmt)
    rows = results.scalars().all()

    if not rows and query_text:
        # Fallback: ILIKE search on summary
        pattern = f"%{query_text[:100]}%"
        stmt = (
            select(AgentMemory)
            .where(
                AgentMemory.tenant_id == tenant_id,
                AgentMemory.repo_full_name == repo_full_name,
                AgentMemory.summary.ilike(pattern),
            )
        )
        results = await session.execute(stmt)
        rows = results.scalars().all()

    # Score: keyword overlap count * recency decay
    now = datetime.now(timezone.utc)
    scored: list[tuple[float, AgentMemory]] = []
    query_kw_set = set(query_keywords)

    for row in rows:
        overlap_count = len(set(row.keywords) & query_kw_set) if query_keywords else 1
        age_days = max((now - row.created_at.replace(tzinfo=timezone.utc)).total_seconds() / 86400, 0)
        recency_factor = 1.0 / (1.0 + age_days / 30.0)
        score = overlap_count * recency_factor
        scored.append((score, row))

    scored.sort(key=lambda x: x[0], reverse=True)

    memories = []
    for score, row in scored[:limit]:
        memories.append({
            "id": str(row.id),
            "ticket_id": row.ticket_id,
            "classification": row.classification,
            "summary": row.summary,
            "keywords": row.keywords,
            "resolution_type": row.resolution_type,
            "files_changed": row.files_changed,
            "pr_url": row.pr_url,
            "quality_score": row.quality_score,
            "score": round(score, 3),
            "created_at": row.created_at.isoformat(),
        })

    logger.debug(
        "Memory search results",
        tenant_id=tenant_id,
        repo=repo_full_name,
        query_keywords=query_keywords[:5],
        results_count=len(memories),
    )
    return memories


def render_memories_section(memories: list[dict]) -> str:
    """Render past resolutions as a markdown section for the agent prompt."""
    if not memories:
        return ""

    parts = ["## Past Similar Resolutions"]
    parts.append("The following past resolutions for this repo may be relevant:\n")

    for i, mem in enumerate(memories, 1):
        parts.append(f"### Resolution {i}")
        parts.append(f"- **Type:** {mem['classification']} → {mem['resolution_type']}")
        parts.append(f"- **Summary:** {mem['summary']}")
        if mem.get("files_changed"):
            files_str = ", ".join(f"`{f}`" for f in mem["files_changed"][:5])
            parts.append(f"- **Files changed:** {files_str}")
        if mem.get("pr_url"):
            parts.append(f"- **PR:** {mem['pr_url']}")
        parts.append("")

    return "\n".join(parts)


async def enforce_memory_limit(
    session: AsyncSession,
    tenant_id: str,
    repo_full_name: str,
) -> None:
    """Delete oldest memories beyond the per-repo cap."""
    limit = settings.memory_limit_per_repo

    count_result = await session.execute(
        select(func.count(AgentMemory.id)).where(
            AgentMemory.tenant_id == tenant_id,
            AgentMemory.repo_full_name == repo_full_name,
        )
    )
    total = count_result.scalar() or 0

    if total <= limit:
        return

    # Get IDs of memories to keep (most recent N)
    keep_stmt = (
        select(AgentMemory.id)
        .where(
            AgentMemory.tenant_id == tenant_id,
            AgentMemory.repo_full_name == repo_full_name,
        )
        .order_by(AgentMemory.created_at.desc())
        .limit(limit)
    )
    keep_result = await session.execute(keep_stmt)
    keep_ids = [row[0] for row in keep_result.all()]

    # Delete all others
    if keep_ids:
        await session.execute(
            delete(AgentMemory).where(
                AgentMemory.tenant_id == tenant_id,
                AgentMemory.repo_full_name == repo_full_name,
                AgentMemory.id.notin_(keep_ids),
            )
        )

    deleted = total - limit
    logger.info(
        "Enforced memory limit",
        tenant_id=tenant_id,
        repo=repo_full_name,
        deleted=deleted,
    )

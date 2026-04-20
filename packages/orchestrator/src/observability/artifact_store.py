from __future__ import annotations

from typing import Any

from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.models import WorkflowArtifact


async def register_artifact(
    db_session: AsyncSession,
    *,
    tenant_id: str,
    run_id: str,
    session_id: str,
    key: str,
    kind: str,
    path: str,
    metadata: dict[str, Any],
    runtime_spec_id: str | None = None,
    storage_backend: str = "filesystem",
    content_type: str | None = None,
    size_bytes: int | None = None,
) -> None:
    await db_session.execute(
        insert(WorkflowArtifact).values(
            tenant_id=tenant_id,
            run_id=run_id,
            session_id=session_id,
            runtime_spec_id=runtime_spec_id,
            artifact_key=key,
            artifact_type=kind,
            storage_backend=storage_backend,
            path=path,
            content_type=content_type,
            size_bytes=size_bytes,
            artifact_metadata=metadata,
        )
        .on_conflict_do_nothing(
            index_elements=[WorkflowArtifact.run_id, WorkflowArtifact.artifact_key]
        )
    )

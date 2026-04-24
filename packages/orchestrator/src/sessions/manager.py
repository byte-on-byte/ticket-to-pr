from __future__ import annotations

from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.models import AgentSession
from src.shared.logger import logger


class SessionManager:
    """CRUD operations for agent_sessions table."""

    async def create(
        self,
        session: AsyncSession,
        ticket_id: str,
        tenant_id: str,
        environment_config_id: str | None = None,
        environment_id: str = "",
        agent_backend: str = "",
        timeout_seconds: int = 1800,
    ) -> str:
        """Create a new session in 'provisioning' state. Returns session_id."""
        session_id = str(uuid4())
        now = datetime.now(timezone.utc)

        agent_session = AgentSession(
            id=session_id,
            ticket_id=ticket_id,
            tenant_id=tenant_id,
            environment_config_id=environment_config_id,
            environment_id=environment_id,
            status="provisioning",
            agent_backend=agent_backend,
            timeout_seconds=timeout_seconds,
            progress_key=f"session:progress:{session_id}",
            started_at=now,
            heartbeat_at=now,
            created_at=now,
        )
        session.add(agent_session)
        await session.flush()

        logger.info(
            "Created agent session",
            session_id=session_id,
            ticket_id=ticket_id,
            tenant_id=tenant_id,
        )
        return session_id

    async def update_status(
        self,
        session: AsyncSession,
        session_id: str,
        status: str,
        **kwargs: object,
    ) -> None:
        """Update session status and optional fields."""
        values: dict = {"status": status}
        if status == "completed":
            values["completed_at"] = datetime.now(timezone.utc)
        values.update(kwargs)

        await session.execute(
            update(AgentSession).where(AgentSession.id == session_id).values(**values)
        )
        logger.info("Updated session status", session_id=session_id, status=status)

    async def record_heartbeat(self, session: AsyncSession, session_id: str) -> None:
        """Touch heartbeat_at timestamp."""
        await session.execute(
            update(AgentSession)
            .where(AgentSession.id == session_id)
            .values(heartbeat_at=datetime.now(timezone.utc))
        )

    async def set_result(
        self, session: AsyncSession, session_id: str, result: dict
    ) -> None:
        """Store JSON result and mark as completed."""
        now = datetime.now(timezone.utc)
        await session.execute(
            update(AgentSession)
            .where(AgentSession.id == session_id)
            .values(
                status="completed",
                result=result,
                completed_at=now,
            )
        )
        logger.info("Session completed", session_id=session_id)

    async def store_result(
        self, session: AsyncSession, session_id: str, result: dict
    ) -> None:
        """Store JSON result without changing lifecycle status."""
        await session.execute(
            update(AgentSession)
            .where(AgentSession.id == session_id)
            .values(result=result)
        )
        logger.info("Stored session result", session_id=session_id)

    async def set_error(
        self, session: AsyncSession, session_id: str, error: str
    ) -> None:
        """Store error message and mark as failed."""
        now = datetime.now(timezone.utc)
        await session.execute(
            update(AgentSession)
            .where(AgentSession.id == session_id)
            .values(
                status="failed",
                error=error,
                completed_at=now,
            )
        )
        logger.info("Session failed", session_id=session_id, error=error[:200])

    async def set_awaiting_input(
        self, session: AsyncSession, session_id: str, question: str
    ) -> None:
        """Store question and set status to awaiting_input."""
        await session.execute(
            update(AgentSession)
            .where(AgentSession.id == session_id)
            .values(
                status="awaiting_input",
                pending_question=question,
            )
        )
        logger.info("Session awaiting input", session_id=session_id)

    async def increment_resume(
        self, session: AsyncSession, session_id: str
    ) -> None:
        """Increment resume_count when session is resumed."""
        result = await session.execute(
            select(AgentSession).where(AgentSession.id == session_id)
        )
        agent_session = result.scalar_one()
        await session.execute(
            update(AgentSession)
            .where(AgentSession.id == session_id)
            .values(
                resume_count=agent_session.resume_count + 1,
                status="running",
                pending_question=None,
            )
        )

    async def store_metadata(
        self,
        session: AsyncSession,
        session_id: str,
        *,
        token_usage: dict | None = None,
        turns_completed: int | None = None,
        cost_usd: float | None = None,
        llm_model: str | None = None,
        claude_session_id: str | None = None,
        codex_thread_id: str | None = None,
        last_event_sequence: int | None = None,
        mcp_servers_loaded: list[str] | None = None,
    ) -> None:
        """Store observability metadata and runtime cursor fields on the session."""
        values: dict = {}
        if token_usage is not None:
            values["token_usage"] = token_usage
        if turns_completed is not None:
            values["turns_completed"] = turns_completed
        if cost_usd is not None:
            values["cost_usd"] = cost_usd
        if llm_model is not None:
            values["llm_model"] = llm_model
        if claude_session_id is not None:
            values["claude_session_id"] = claude_session_id
        if codex_thread_id is not None:
            values["codex_thread_id"] = codex_thread_id
        if last_event_sequence is not None:
            values["last_event_sequence"] = last_event_sequence
        if mcp_servers_loaded is not None:
            values["mcp_servers_loaded"] = mcp_servers_loaded

        if not values:
            return

        await session.execute(
            update(AgentSession).where(AgentSession.id == session_id).values(**values)
        )
        logger.debug("Stored session metadata", session_id=session_id, keys=list(values.keys()))

    async def set_pipeline_summary(
        self,
        session: AsyncSession,
        session_id: str,
        summary: dict,
    ) -> None:
        """Persist condensed pipeline/agent summary for historical observability."""
        await session.execute(
            update(AgentSession)
            .where(AgentSession.id == session_id)
            .values(pipeline_summary=summary)
        )
        logger.debug("Stored pipeline summary", session_id=session_id)

    async def get(self, session: AsyncSession, session_id: str) -> AgentSession | None:
        """Retrieve a session by ID."""
        result = await session.execute(
            select(AgentSession).where(AgentSession.id == session_id)
        )
        return result.scalar_one_or_none()

"""Session monitoring — heartbeat, timeout sweeps, stale cleanup."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

from sqlalchemy import select, update

from src.config import settings
from src.db.models import AgentSession
from src.db.session import async_session_factory
from src.environments.factory import get_environment
from src.environments.types import EnvironmentBackend, EnvironmentConfig
from src.shared.logger import logger
from src.workflows.control_plane import update_agent_run


async def timeout_sweep() -> int:
    """Find sessions with stale heartbeats and mark them as timed out.

    Returns the number of sessions timed out.
    """
    # Sessions that are "running" but haven't sent a heartbeat in 2x their timeout
    count = 0
    async with async_session_factory() as session:
        result = await session.execute(
            select(AgentSession).where(
                AgentSession.status == "running",
                AgentSession.heartbeat_at.isnot(None),
            )
        )
        scalars = result.scalars()
        if asyncio.iscoroutine(scalars):
            scalars = await scalars
        running_sessions = scalars.all()
        if asyncio.iscoroutine(running_sessions):
            running_sessions = await running_sessions

        now = datetime.now(timezone.utc)
        for agent_session in running_sessions:
            timeout_delta = timedelta(seconds=agent_session.timeout_seconds * 2)
            if agent_session.heartbeat_at and (now - agent_session.heartbeat_at) > timeout_delta:
                session_result = getattr(agent_session, "result", None)
                is_phase1_runtime = (
                    isinstance(session_result, dict)
                    and bool(session_result.get("phase1Runtime"))
                )
                if is_phase1_runtime and getattr(agent_session, "last_event_sequence", 0) > 0:
                    timeout_error = (
                        f"Session timed out after durable event {agent_session.last_event_sequence}"
                    )
                elif is_phase1_runtime:
                    timeout_error = "No phase-1 events received before timeout"
                else:
                    timeout_error = "Session timed out"
                await session.execute(
                    update(AgentSession)
                    .where(AgentSession.id == agent_session.id)
                    .values(status="timeout", completed_at=now, error=timeout_error)
                )
                if isinstance(session_result, dict) and session_result.get("runId"):
                    await update_agent_run(
                        session,
                        run_id=str(session_result["runId"]),
                        status="failed",
                        error_message=timeout_error,
                        completed_at=now,
                    )
                count += 1
                logger.warning(
                    "Session timed out",
                    session_id=str(agent_session.id),
                    last_heartbeat=str(agent_session.heartbeat_at),
                )

        if count > 0:
            await session.commit()

    return count


async def cleanup_stale_awaiting() -> int:
    """Find awaiting_input sessions older than the configured timeout and clean them up.

    Returns the number of sessions cleaned up.
    """
    max_hours = settings.awaiting_input_timeout_hours
    cutoff = datetime.now(timezone.utc) - timedelta(hours=max_hours)
    count = 0

    async with async_session_factory() as session:
        result = await session.execute(
            select(AgentSession).where(
                AgentSession.status == "awaiting_input",
                AgentSession.heartbeat_at < cutoff,
            )
        )
        scalars = result.scalars()
        if asyncio.iscoroutine(scalars):
            scalars = await scalars
        stale_sessions = scalars.all()
        if asyncio.iscoroutine(stale_sessions):
            stale_sessions = await stale_sessions

        for agent_session in stale_sessions:
            # Try to cleanup the environment
            if agent_session.environment_id:
                try:
                    # We need the environment config to reconnect — try to reconstruct
                    # from the session's environment_config_id
                    env_config = EnvironmentConfig(
                        backend=EnvironmentBackend("local"),  # Best effort
                        config={},
                    )
                    env = get_environment(env_config)
                    await env.reconnect(agent_session.environment_id)
                    await env.cleanup()
                except Exception as e:
                    logger.warning(
                        "Failed to cleanup stale environment",
                        session_id=str(agent_session.id),
                        error=str(e),
                    )

            await session.execute(
                update(AgentSession)
                .where(AgentSession.id == agent_session.id)
                .values(
                    status="timeout",
                    completed_at=datetime.now(timezone.utc),
                    error=f"Awaiting input timed out after {max_hours} hours",
                )
            )
            session_result = getattr(agent_session, "result", None)
            if isinstance(session_result, dict) and session_result.get("runId"):
                await update_agent_run(
                    session,
                    run_id=str(session_result["runId"]),
                    status="failed",
                    error_message=f"Awaiting input timed out after {max_hours} hours",
                    completed_at=datetime.now(timezone.utc),
                )
            count += 1
            logger.info(
                "Cleaned up stale awaiting_input session",
                session_id=str(agent_session.id),
            )

        if count > 0:
            await session.commit()

    return count


async def monitor_loop() -> None:
    """Background loop that runs periodic sweeps."""
    logger.info("Session monitor started")
    while True:
        try:
            timed_out = await timeout_sweep()
            stale = await cleanup_stale_awaiting()
            if timed_out or stale:
                logger.info(
                    "Monitor sweep completed",
                    timed_out=timed_out,
                    stale_cleaned=stale,
                )
        except Exception as e:
            logger.error("Monitor sweep failed", error=str(e))

        await asyncio.sleep(60)  # Run every minute

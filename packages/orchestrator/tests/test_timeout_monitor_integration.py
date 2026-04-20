from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest


@pytest.mark.asyncio
async def test_timeout_sweep_marks_phase1_sessions_with_clear_no_event_error(
    monkeypatch: pytest.MonkeyPatch,
):
    from src.sessions import monitor

    stale_session = SimpleNamespace(
        id="session-1",
        status="running",
        heartbeat_at=datetime.now(timezone.utc) - timedelta(seconds=31),
        timeout_seconds=10,
        last_event_sequence=0,
        agent_backend="codex",
    )

    db_session = AsyncMock()
    execute_result = AsyncMock()
    execute_result.scalars.return_value.all.return_value = [stale_session]
    db_session.execute.side_effect = [execute_result, None]

    @asynccontextmanager
    async def fake_session_factory():
        yield db_session

    monkeypatch.setattr(monitor, "async_session_factory", fake_session_factory)

    count = await monitor.timeout_sweep()

    assert count == 1
    update_call = db_session.execute.await_args_list[1].args[0]
    compiled = str(update_call.compile().params)
    assert "No phase-1 events received before timeout" in compiled

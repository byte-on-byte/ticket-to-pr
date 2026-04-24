import pytest
from unittest.mock import AsyncMock, Mock

from src.sessions.manager import SessionManager


@pytest.fixture
def mock_db_session():
    session = Mock()
    session.add = Mock()
    session.flush = AsyncMock()
    session.execute = AsyncMock()
    return session


@pytest.fixture
def session_mgr():
    return SessionManager()


@pytest.mark.asyncio
async def test_create_session(session_mgr, mock_db_session):
    session_id = await session_mgr.create(
        session=mock_db_session,
        ticket_id="ticket-123",
        tenant_id="tenant-abc",
        environment_id="env-xyz",
        agent_backend="codex",
    )

    assert session_id is not None
    assert len(session_id) == 36  # UUID format
    mock_db_session.add.assert_called_once()
    mock_db_session.flush.assert_called_once()


@pytest.mark.asyncio
async def test_update_status(session_mgr, mock_db_session):
    await session_mgr.update_status(mock_db_session, "session-123", "running")
    mock_db_session.execute.assert_called_once()


@pytest.mark.asyncio
async def test_record_heartbeat(session_mgr, mock_db_session):
    await session_mgr.record_heartbeat(mock_db_session, "session-123")
    mock_db_session.execute.assert_called_once()


@pytest.mark.asyncio
async def test_set_result(session_mgr, mock_db_session):
    result = {"outcome": "pr_created", "prUrl": "https://github.com/org/repo/pull/1"}
    await session_mgr.set_result(mock_db_session, "session-123", result)
    mock_db_session.execute.assert_called_once()


@pytest.mark.asyncio
async def test_store_result_without_status_change(session_mgr, mock_db_session):
    result = {"agentPhase": "repo_selection"}
    await session_mgr.store_result(mock_db_session, "session-123", result)
    mock_db_session.execute.assert_called_once()


@pytest.mark.asyncio
async def test_set_error(session_mgr, mock_db_session):
    await session_mgr.set_error(mock_db_session, "session-123", "Something went wrong")
    mock_db_session.execute.assert_called_once()


@pytest.mark.asyncio
async def test_set_awaiting_input(session_mgr, mock_db_session):
    await session_mgr.set_awaiting_input(
        mock_db_session, "session-123", "What database version?"
    )
    mock_db_session.execute.assert_called_once()

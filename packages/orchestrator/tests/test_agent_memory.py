import pytest
from datetime import datetime, timezone, timedelta
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

from src.services.agent_memory import (
    render_memories_section,
    search_memories,
    store_memory,
)


# ── render_memories_section ──────────────────────────────────────────

def test_render_empty_memories():
    assert render_memories_section([]) == ""


def test_render_single_memory():
    memories = [{
        "id": "mem-1",
        "ticket_id": "ticket-1",
        "classification": "bug",
        "summary": "Fixed null pointer in auth middleware by adding guard clause",
        "keywords": ["auth", "null", "middleware"],
        "resolution_type": "pr_created",
        "files_changed": ["src/middleware/auth.py", "tests/test_auth.py"],
        "pr_url": "https://github.com/org/repo/pull/42",
        "quality_score": 0.9,
        "score": 2.5,
        "created_at": "2025-01-15T10:00:00",
    }]
    result = render_memories_section(memories)
    assert "## Past Similar Resolutions" in result
    assert "### Resolution 1" in result
    assert "bug" in result
    assert "pr_created" in result
    assert "null pointer" in result
    assert "`src/middleware/auth.py`" in result
    assert "https://github.com/org/repo/pull/42" in result


def test_render_multiple_memories():
    memories = [
        {
            "id": "mem-1",
            "ticket_id": "t1",
            "classification": "bug",
            "summary": "Fixed crash in payment processing",
            "keywords": ["payment", "crash"],
            "resolution_type": "pr_created",
            "files_changed": ["src/payments.py"],
            "pr_url": None,
            "quality_score": None,
            "score": 3.0,
            "created_at": "2025-02-01T00:00:00",
        },
        {
            "id": "mem-2",
            "ticket_id": "t2",
            "classification": "config_issue",
            "summary": "Resolved by updating env variable",
            "keywords": ["config", "env"],
            "resolution_type": "resolved",
            "files_changed": [],
            "pr_url": None,
            "quality_score": None,
            "score": 1.5,
            "created_at": "2025-01-20T00:00:00",
        },
    ]
    result = render_memories_section(memories)
    assert "### Resolution 1" in result
    assert "### Resolution 2" in result
    assert "Fixed crash" in result
    assert "Resolved by updating" in result


def test_render_memory_without_pr_url():
    memories = [{
        "id": "mem-1",
        "ticket_id": "t1",
        "classification": "config_issue",
        "summary": "Answered config question",
        "keywords": ["config"],
        "resolution_type": "resolved",
        "files_changed": [],
        "pr_url": None,
        "quality_score": None,
        "score": 1.0,
        "created_at": "2025-01-01T00:00:00",
    }]
    result = render_memories_section(memories)
    assert "**PR:**" not in result


# ── store_memory ─────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_store_memory_success():
    mock_session = AsyncMock()
    mock_session.flush = AsyncMock()

    # Mock the count query for enforce_memory_limit
    count_result = MagicMock()
    count_result.scalar.return_value = 1
    mock_session.execute.return_value = count_result

    result = await store_memory(
        mock_session,
        tenant_id="t1",
        repo_full_name="org/repo",
        ticket_id="ticket-1",
        classification="bug",
        summary="Fixed the auth bug",
        keywords=["auth", "bug", "fix"],
        resolution_type="pr_created",
        files_changed=["src/auth.py"],
        pr_url="https://github.com/org/repo/pull/1",
    )

    assert result is not None
    mock_session.add.assert_called_once()


@pytest.mark.asyncio
async def test_store_memory_skips_failed():
    mock_session = AsyncMock()
    result = await store_memory(
        mock_session,
        tenant_id="t1",
        repo_full_name="org/repo",
        ticket_id="ticket-1",
        classification="bug",
        summary="Failed attempt",
        keywords=["bug"],
        resolution_type="failed",
    )
    assert result is None
    mock_session.add.assert_not_called()


@pytest.mark.asyncio
async def test_store_memory_skips_empty_summary():
    mock_session = AsyncMock()
    result = await store_memory(
        mock_session,
        tenant_id="t1",
        repo_full_name="org/repo",
        ticket_id="ticket-1",
        classification="bug",
        summary="",
        keywords=["bug"],
        resolution_type="pr_created",
    )
    assert result is None


@pytest.mark.asyncio
async def test_store_memory_skips_empty_keywords():
    mock_session = AsyncMock()
    result = await store_memory(
        mock_session,
        tenant_id="t1",
        repo_full_name="org/repo",
        ticket_id="ticket-1",
        classification="bug",
        summary="Fixed something",
        keywords=[],
        resolution_type="pr_created",
    )
    assert result is None


# ── search_memories ──────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_search_memories_returns_scored_results():
    mock_session = AsyncMock()

    # Create mock memory rows
    now = datetime.now(timezone.utc)
    row1 = MagicMock()
    row1.id = uuid4()
    row1.ticket_id = "t1"
    row1.classification = "bug"
    row1.summary = "Fixed auth crash"
    row1.keywords = ["auth", "crash", "middleware"]
    row1.resolution_type = "pr_created"
    row1.files_changed = ["src/auth.py"]
    row1.pr_url = "https://github.com/org/repo/pull/1"
    row1.quality_score = 0.9
    row1.created_at = now - timedelta(days=5)

    row2 = MagicMock()
    row2.id = uuid4()
    row2.ticket_id = "t2"
    row2.classification = "bug"
    row2.summary = "Fixed login timeout"
    row2.keywords = ["auth", "timeout"]
    row2.resolution_type = "pr_created"
    row2.files_changed = ["src/login.py"]
    row2.pr_url = None
    row2.quality_score = None
    row2.created_at = now - timedelta(days=30)

    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = [row1, row2]
    mock_session.execute.return_value = mock_result

    results = await search_memories(
        mock_session,
        tenant_id="t1",
        repo_full_name="org/repo",
        query_keywords=["auth", "crash"],
    )

    assert len(results) == 2
    # row1 should score higher (more keyword overlap + more recent)
    assert results[0]["summary"] == "Fixed auth crash"
    assert results[0]["score"] > results[1]["score"]


@pytest.mark.asyncio
async def test_search_memories_empty_keywords_returns_empty():
    mock_session = AsyncMock()
    results = await search_memories(
        mock_session,
        tenant_id="t1",
        repo_full_name="org/repo",
        query_keywords=[],
    )
    assert results == []

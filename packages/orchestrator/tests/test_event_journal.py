from unittest.mock import AsyncMock

import pytest
from sqlalchemy.dialects import postgresql

from src.observability.artifact_store import register_artifact
from src.observability.event_journal import assign_sequence_numbers, register_events


def test_assign_sequence_numbers_is_monotonic():
    seqs = assign_sequence_numbers(
        start=10,
        events=[{"name": "thread.started"}, {"name": "turn.started"}],
    )

    assert [item["sequence"] for item in seqs] == [11, 12]


@pytest.mark.asyncio
async def test_register_events_uses_postgres_conflict_handling_for_duplicate_sequences():
    db_session = AsyncMock()

    await register_events(
        db_session,
        tenant_id="tenant-1",
        run_id="00000000-0000-0000-0000-000000000001",
        session_id="00000000-0000-0000-0000-000000000002",
        start_sequence=10,
        events=[
            {"name": "thread.started", "payload": {}},
            {"name": "turn.started", "payload": {"turn_id": "t1"}},
        ],
    )

    statement = db_session.execute.await_args.args[0]
    compiled = statement.compile(dialect=postgresql.dialect())
    sql = str(compiled)

    assert "ON CONFLICT (run_id, sequence) DO NOTHING" in sql
    assert "event_type" in sql
    assert compiled.params["event_type_m0"] == "thread.started"
    assert compiled.params["event_type_m1"] == "turn.started"


@pytest.mark.asyncio
async def test_register_artifact_uses_postgres_conflict_handling_for_duplicate_keys():
    db_session = AsyncMock()

    await register_artifact(
        db_session,
        tenant_id="tenant-1",
        run_id="00000000-0000-0000-0000-000000000001",
        session_id="00000000-0000-0000-0000-000000000002",
        key="codex-output",
        kind="transcript",
        path="/tmp/codex-output.jsonl",
        metadata={"contentType": "application/jsonl"},
    )

    statement = db_session.execute.await_args.args[0]
    compiled = statement.compile(dialect=postgresql.dialect())
    sql = str(compiled)

    assert "ON CONFLICT (run_id, artifact_key) DO NOTHING" in sql
    assert "artifact_key" in sql
    assert compiled.params["artifact_key"] == "codex-output"

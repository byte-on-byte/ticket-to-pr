from __future__ import annotations

from typing import Any, Iterable

from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.models import WorkflowEvent


def assign_sequence_numbers(*, start: int, events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    numbered: list[dict[str, Any]] = []
    for offset, event in enumerate(events, start=1):
        numbered.append({**event, "sequence": start + offset})
    return numbered


def _event_type_for(event: dict[str, Any]) -> str:
    return str(event.get("eventType") or event.get("event_type") or event.get("name") or "unknown")


def _event_family_for(event: dict[str, Any], event_type: str) -> str | None:
    family = event.get("eventFamily") or event.get("event_family")
    if family is not None:
        return str(family)
    head, _, _tail = event_type.partition(".")
    return head or None


async def register_events(
    db_session: AsyncSession,
    *,
    tenant_id: str,
    run_id: str,
    session_id: str,
    events: Iterable[dict[str, Any]],
    start_sequence: int = 0,
    runtime_spec_id: str | None = None,
    source: str = "codex",
) -> list[dict[str, Any]]:
    raw_events = list(events)
    numbered = assign_sequence_numbers(start=start_sequence, events=raw_events)
    if not numbered:
        return numbered

    rows = []
    for event in numbered:
        event_type = _event_type_for(event)
        rows.append({
            "tenant_id": tenant_id,
            "run_id": run_id,
            "session_id": session_id,
            "runtime_spec_id": runtime_spec_id,
            "sequence": event["sequence"],
            "source": str(event.get("source", source)),
            "event_type": event_type,
            "event_family": _event_family_for(event, event_type),
            "artifact_key": event.get("artifactKey") or event.get("artifact_key"),
            "payload": event.get("payload", {}),
        })

    statement = insert(WorkflowEvent).values(rows).on_conflict_do_nothing(
        index_elements=[WorkflowEvent.run_id, WorkflowEvent.sequence]
    )
    await db_session.execute(statement)
    return numbered

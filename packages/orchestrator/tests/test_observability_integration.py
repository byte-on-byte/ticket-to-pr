from __future__ import annotations

from datetime import datetime, timezone


def test_build_result_payload_carries_phase1_runtime_observability_fields():
    from src.workers.agent_worker import _build_result_payload

    payload = _build_result_payload(
        {
            "runId": "11111111-1111-1111-1111-111111111111",
            "runtimeSpecId": "22222222-2222-2222-2222-222222222222",
            "artifactKeys": ["runtime-spec", "codex-output"],
            "eventStats": {"captured": 2, "persisted": 2, "lastSequence": 2},
        },
        {"outcome": "resolved", "response": "done", "classification": "bug"},
        started_at=datetime(2026, 4, 20, tzinfo=timezone.utc),
    )

    assert payload["runId"] == "11111111-1111-1111-1111-111111111111"
    assert payload["runtimeSpecId"] == "22222222-2222-2222-2222-222222222222"
    assert payload["artifactKeys"] == ["runtime-spec", "codex-output"]
    assert payload["eventStats"]["lastSequence"] == 2


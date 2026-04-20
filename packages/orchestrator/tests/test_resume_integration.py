from __future__ import annotations

from types import SimpleNamespace


def test_resolve_phase1_resume_run_id_prefers_payload_then_session_result():
    from src.workers.agent_worker import _resolve_phase1_resume_run_id

    assert _resolve_phase1_resume_run_id(
        {"runId": "11111111-1111-1111-1111-111111111111"},
        SimpleNamespace(result={"runId": "22222222-2222-2222-2222-222222222222"}),
    ) == "11111111-1111-1111-1111-111111111111"

    assert _resolve_phase1_resume_run_id(
        {},
        SimpleNamespace(result={"runId": "22222222-2222-2222-2222-222222222222"}),
    ) == "22222222-2222-2222-2222-222222222222"


from __future__ import annotations

from src.workers.agent_worker import _build_phase1_payload


def test_build_phase1_payload_injects_resolved_agent_credentials() -> None:
    payload = _build_phase1_payload(
        {
            "tenantId": "tenant-1",
            "environmentBackend": "e2b",
            "environmentConfig": {},
        },
        agent_credentials={"apiKey": "sk-test"},
        environment_config=None,
    )

    assert payload["agentCredentials"] == {"apiKey": "sk-test"}


def test_build_phase1_payload_uses_resolved_environment_config_and_metadata() -> None:
    payload = _build_phase1_payload(
        {
            "tenantId": "tenant-1",
            "environmentBackend": "e2b",
            "environmentConfig": {"template_id": "stale"},
            "environmentMetadata": {"sandbox_id": "sbx-123"},
        },
        agent_credentials={"apiKey": "sk-test"},
        environment_config={
            "config": {
                "api_key": "e2b-secret",
                "template_id": "base",
            },
        },
    )

    assert payload["environmentConfig"] == {
        "api_key": "e2b-secret",
        "template_id": "base",
        "sandbox_id": "sbx-123",
    }

from __future__ import annotations

from datetime import datetime, timezone

from src.workers.agent_worker import _build_result_payload, _normalize_outcome_for_request


def _started_at() -> datetime:
    return datetime(2026, 4, 21, 12, 0, 0, tzinfo=timezone.utc)


def test_build_result_payload_preserves_answered_status() -> None:
    payload = _build_result_payload(
        {
            "ticketId": "ticket-1",
            "tenantId": "tenant-1",
            "classification": "unknown",
        },
        {
            "outcome": "answered",
            "classification": "unknown",
            "response": "Here is how the current behavior works.",
        },
        started_at=_started_at(),
    )

    assert payload["status"] == "answered"
    assert payload["classification"] == "unknown"
    assert payload["failureReason"] is None


def test_build_result_payload_keeps_resolved_status_for_config_guidance() -> None:
    payload = _build_result_payload(
        {
            "ticketId": "ticket-2",
            "tenantId": "tenant-1",
            "ticketTitle": "Codex configuration help",
            "ticketDescription": "Which environment and webhook settings should I check?",
            "classification": "config_issue",
        },
        {
            "outcome": "resolved",
            "classification": "config_issue",
            "response": "Set FEATURE_FLAG_X=true in the worker environment.",
        },
        started_at=_started_at(),
    )

    assert payload["status"] == "resolved"
    assert payload["classification"] == "config_issue"


def test_build_result_payload_remaps_non_config_resolution_to_answered() -> None:
    payload = _build_result_payload(
        {
            "ticketId": "ticket-3",
            "tenantId": "tenant-1",
            "ticketTitle": "How does the hero CTA behave on mobile?",
            "ticketDescription": "Investigate the code and explain the current behavior only.",
            "classification": "unknown",
        },
        {
            "outcome": "resolved",
            "classification": "config_issue",
            "response": "The CTA stacks vertically and opens the waitlist modal.",
        },
        started_at=_started_at(),
    )

    assert payload["status"] == "answered"
    assert payload["classification"] == "unknown"


def test_normalize_outcome_wraps_plain_direct_responses_in_summary_heading() -> None:
    normalized = _normalize_outcome_for_request(
        {
            "ticketTitle": "How does this behave?",
            "ticketDescription": "Explain current behavior only.",
            "classification": "unknown",
        },
        {
            "outcome": "answered",
            "classification": "unknown",
            "response": "The waitlist button opens the shared modal.",
        },
    )

    assert normalized["response"] == "## Summary\nThe waitlist button opens the shared modal."


def test_normalize_outcome_promotes_short_summary_and_technical_markers_to_headings() -> None:
    normalized = _normalize_outcome_for_request(
        {
            "ticketTitle": "How does this behave?",
            "ticketDescription": "Explain current behavior only.",
            "classification": "unknown",
        },
        {
            "outcome": "answered",
            "classification": "unknown",
            "response": (
                "Short summary: The CTA uses shared waitlist context to open the modal.\n\n"
                "Technical details: Hero, Navbar, and Pricing call openModal from useWaitlist."
            ),
        },
    )

    assert normalized["response"] == (
        "## Summary\n"
        "The CTA uses shared waitlist context to open the modal.\n\n"
        "## Technical Details (optional)\n"
        "Hero, Navbar, and Pricing call openModal from useWaitlist."
    )

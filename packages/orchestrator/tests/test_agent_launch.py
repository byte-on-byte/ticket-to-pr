import pytest

from src.pipeline.types import PipelineContext
from src.stages.agent_launch import AgentLaunchStage


@pytest.mark.asyncio
async def test_agent_prompt_includes_full_thread_and_media_context():
    stage = AgentLaunchStage()
    ctx = PipelineContext(
        ticket_id="ticket-12345678",
        tenant_id="acme",
        title="Investigate the failing login flow",
        description="The latest reply says the failure still happens in production.",
        thread=[
            {
                "author": "Alice",
                "body": "Initial report from the customer\n[Image: login form shows a 500 error modal]",
                "timestamp": "2026-04-21T10:00:00Z",
            },
            {
                "author": "Bob",
                "body": "Additional logs attached\n[Attachment: server-log.txt (text/plain)]",
                "timestamp": "2026-04-21T10:05:00Z",
            },
        ],
        target_repos=["acme/web-app"],
        assembled_context="Relevant repo context",
    )

    result = await stage.execute(ctx)

    assert "## Thread" in result.agent_prompt
    assert "[Alice]: Initial report from the customer" in result.agent_prompt
    assert "[Image: login form shows a 500 error modal]" in result.agent_prompt
    assert "[Bob]: Additional logs attached" in result.agent_prompt
    assert "[Attachment: server-log.txt (text/plain)]" in result.agent_prompt


@pytest.mark.asyncio
async def test_agent_prompt_requires_plain_language_first_with_optional_technical_details():
    stage = AgentLaunchStage()
    ctx = PipelineContext(
        ticket_id="ticket-12345678",
        tenant_id="acme",
        title="Explain why GitHub sync is failing",
        description="The customer wants to understand what is wrong without a PR.",
        thread=[],
        target_repos=["acme/platform"],
        assembled_context="Relevant repo context",
    )

    result = await stage.execute(ctx)

    assert "Start with a short plain-language summary for a non-technical reader." in result.agent_prompt
    assert "## Summary" in result.agent_prompt
    assert "## Technical Details (optional)" in result.agent_prompt
    assert "If technical details are not helpful, omit the technical section." in result.agent_prompt

import json
import pytest
from unittest.mock import patch, MagicMock

from src.pipeline.types import PipelineContext, TicketClassification
from src.stages.triage import TriageStage


def make_mock_openai_response(classification: str, confidence: float, config_resolution: str | None = None):
    """Create a mock OpenAI chat completion response."""
    response_data = {
        "classification": classification,
        "confidence": confidence,
        "reasoning": "Test reasoning",
    }
    if config_resolution:
        response_data["config_resolution"] = config_resolution

    mock_response = MagicMock()
    mock_choice = MagicMock()
    mock_choice.message.content = json.dumps(response_data)
    mock_response.choices = [mock_choice]
    return mock_response


@pytest.mark.asyncio
async def test_triage_bug():
    ctx = PipelineContext(
        ticket_id="test-123",
        title="Login form broken",
        description="The login form throws an error on submit",
    )

    stage = TriageStage()

    with patch("src.stages.triage.openai") as mock_openai:
        mock_client = MagicMock()
        mock_openai.OpenAI.return_value = mock_client
        mock_client.chat.completions.create.return_value = make_mock_openai_response("bug", 0.95)

        result = await stage.execute(ctx)

    assert result.classification == TicketClassification.BUG
    assert result.classification_confidence == 0.95
    assert result.config_resolution is None


@pytest.mark.asyncio
async def test_triage_config_issue_with_resolution():
    ctx = PipelineContext(
        ticket_id="test-456",
        title="How to set API rate limit?",
        description="Need to increase rate limit from 100 to 500 req/min",
    )

    stage = TriageStage()

    with patch("src.stages.triage.openai") as mock_openai:
        mock_client = MagicMock()
        mock_openai.OpenAI.return_value = mock_client
        mock_client.chat.completions.create.return_value = make_mock_openai_response(
            "config_issue", 0.92, "Set RATE_LIMIT=500 in your .env file"
        )

        result = await stage.execute(ctx)

    assert result.classification == TicketClassification.CONFIG_ISSUE
    assert result.classification_confidence == 0.92
    assert result.config_resolution == "Set RATE_LIMIT=500 in your .env file"


@pytest.mark.asyncio
async def test_triage_low_confidence_config_no_resolution():
    ctx = PipelineContext(
        ticket_id="test-789",
        title="Config thing",
        description="Something about config",
    )

    stage = TriageStage()

    with patch("src.stages.triage.openai") as mock_openai:
        mock_client = MagicMock()
        mock_openai.OpenAI.return_value = mock_client
        mock_client.chat.completions.create.return_value = make_mock_openai_response(
            "config_issue", 0.5, "Maybe try changing the config"
        )

        result = await stage.execute(ctx)

    assert result.classification == TicketClassification.CONFIG_ISSUE
    assert result.config_resolution is None  # Below 0.8 threshold


@pytest.mark.asyncio
async def test_triage_should_always_run():
    stage = TriageStage()
    ctx = PipelineContext()
    assert await stage.should_run(ctx) is True

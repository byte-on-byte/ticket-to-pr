import pytest
from unittest.mock import AsyncMock, MagicMock, patch

from src.services.investigation import (
    should_investigate,
    render_investigation_section,
    run_investigation,
)


# ── should_investigate ───────────────────────────────────────────────

def test_should_investigate_bug_with_complexity_keyword():
    assert should_investigate("bug", description="Users report intermittent crashes on login") is True


def test_should_investigate_bug_with_error_keyword():
    assert should_investigate("bug", description="Getting a traceback in production") is True


def test_should_investigate_bug_with_long_description():
    long_desc = "This is a bug report. " * 30  # > 500 chars
    assert should_investigate("bug", description=long_desc) is True


def test_should_not_investigate_simple_bug():
    assert should_investigate("bug", description="Button color is wrong") is False


def test_should_not_investigate_feature():
    assert should_investigate("feature", description="Add error handling for crashes") is False


def test_should_not_investigate_config():
    assert should_investigate("config_issue", description="Getting timeout errors") is False


@patch("src.services.investigation.settings")
def test_should_not_investigate_when_disabled(mock_settings):
    mock_settings.enable_investigation = False
    assert should_investigate("bug", description="Intermittent crash on login") is False


# ── render_investigation_section ─────────────────────────────────────

def test_render_empty_findings():
    assert render_investigation_section({}) == ""
    assert render_investigation_section(None) == ""


def test_render_full_findings():
    findings = {
        "root_cause": "Race condition in session cleanup",
        "affected_files": ["src/session.py", "src/cleanup.py"],
        "related_code": "def cleanup_session(sid):\n    ...",
        "suggested_approach": "Add mutex lock around session cleanup",
        "confidence": "high",
        "additional_context": "The issue only occurs under high load",
    }
    result = render_investigation_section(findings)
    assert "## Investigation Findings" in result
    assert "Race condition" in result
    assert "`src/session.py`" in result
    assert "cleanup_session" in result
    assert "mutex lock" in result
    assert "high" in result
    assert "high load" in result


def test_render_partial_findings():
    findings = {
        "root_cause": "Missing null check",
        "affected_files": [],
        "confidence": "medium",
    }
    result = render_investigation_section(findings)
    assert "Missing null check" in result
    assert "medium" in result
    assert "**Affected files:**" not in result  # empty list


# ── run_investigation ────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_run_investigation_success():
    """Test successful investigation that produces _investigation.json."""
    env = AsyncMock()
    env.working_dir = "/workspace"
    env.run_command.return_value = MagicMock(stdout="", stderr="", exit_code=0)
    env.read_file.return_value = '{"root_cause": "Null pointer", "affected_files": ["src/auth.py"], "confidence": "high"}'

    with patch("src.coding_agents.environment_agent.EnvironmentCodingAgent") as MockAgent:
        mock_agent = AsyncMock()
        mock_agent.run.return_value = MagicMock(output="Agent output")
        MockAgent.return_value = mock_agent

        result = await run_investigation(
            env,
            backend_id="claude_code",
            credentials={},
            title="Auth crash",
            description="Users see null pointer error",
            timeout=60,
        )

    assert result is not None
    assert result["root_cause"] == "Null pointer"
    assert result["confidence"] == "high"


@pytest.mark.asyncio
async def test_run_investigation_no_result_file():
    """Test investigation where agent doesn't write _investigation.json."""
    env = AsyncMock()
    env.working_dir = "/workspace"
    env.run_command.return_value = MagicMock(stdout="", stderr="", exit_code=0)
    env.read_file.side_effect = FileNotFoundError("_investigation.json not found")

    with patch("src.coding_agents.environment_agent.EnvironmentCodingAgent") as MockAgent:
        mock_agent = AsyncMock()
        mock_agent.run.return_value = MagicMock(output="Agent output")
        MockAgent.return_value = mock_agent

        result = await run_investigation(
            env,
            backend_id="claude_code",
            credentials={},
            title="Bug",
            description="Something broke",
        )

    assert result is None


@pytest.mark.asyncio
async def test_run_investigation_agent_error():
    """Test investigation where the agent throws an exception."""
    env = AsyncMock()
    env.working_dir = "/workspace"
    env.run_command.return_value = MagicMock(stdout="", stderr="", exit_code=0)

    with patch("src.coding_agents.environment_agent.EnvironmentCodingAgent") as MockAgent:
        mock_agent = AsyncMock()
        mock_agent.run.side_effect = RuntimeError("Agent crashed")
        MockAgent.return_value = mock_agent

        result = await run_investigation(
            env,
            backend_id="claude_code",
            credentials={},
            title="Bug",
            description="Something broke",
        )

    assert result is None


@pytest.mark.asyncio
async def test_run_investigation_invalid_json():
    """Test investigation where _investigation.json has invalid JSON."""
    env = AsyncMock()
    env.working_dir = "/workspace"
    env.run_command.return_value = MagicMock(stdout="", stderr="", exit_code=0)
    env.read_file.return_value = "not valid json {{"

    with patch("src.coding_agents.environment_agent.EnvironmentCodingAgent") as MockAgent:
        mock_agent = AsyncMock()
        mock_agent.run.return_value = MagicMock(output="Agent output")
        MockAgent.return_value = mock_agent

        result = await run_investigation(
            env,
            backend_id="claude_code",
            credentials={},
            title="Bug",
            description="Something broke",
        )

    assert result is None

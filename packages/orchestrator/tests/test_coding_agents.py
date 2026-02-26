import pytest
from unittest.mock import AsyncMock, MagicMock

from src.coding_agents.types import CodingAgent, CodingAgentResult
from src.coding_agents.environment_agent import EnvironmentCodingAgent


# ── EnvironmentCodingAgent implements CodingAgent ─────────────────────

def test_environment_agent_is_coding_agent():
    assert issubclass(EnvironmentCodingAgent, CodingAgent)


# ── Command building ──────────────────────────────────────────────────

def test_build_command_codex():
    env = MagicMock()
    agent = EnvironmentCodingAgent("codex", env, {})
    cmd = agent._build_command()
    assert "codex exec" in cmd
    assert "--full-auto" in cmd


def test_build_command_codex_with_model():
    env = MagicMock()
    agent = EnvironmentCodingAgent("codex", env, {"model": "o3"})
    cmd = agent._build_command()
    assert "--model o3" in cmd


def test_build_command_claude():
    env = MagicMock()
    agent = EnvironmentCodingAgent("claude_code", env, {})
    cmd = agent._build_command()
    assert "claude -p" in cmd
    assert "--allowedTools" in cmd


def test_build_command_opencode():
    env = MagicMock()
    agent = EnvironmentCodingAgent("opencode", env, {})
    cmd = agent._build_command()
    assert "opencode run" in cmd


def test_build_command_unknown_raises():
    env = MagicMock()
    agent = EnvironmentCodingAgent("unknown", env, {})
    with pytest.raises(ValueError, match="Unknown agent backend"):
        agent._build_command()


# ── Env prefix building ──────────────────────────────────────────────

def test_env_prefix_codex_with_api_key():
    env = MagicMock()
    agent = EnvironmentCodingAgent("codex", env, {"apiKey": "sk-test"})
    prefix = agent._build_env_prefix()
    assert "OPENAI_API_KEY=sk-test" in prefix


def test_env_prefix_claude_with_api_key():
    env = MagicMock()
    agent = EnvironmentCodingAgent("claude_code", env, {"apiKey": "sk-ant-test"})
    prefix = agent._build_env_prefix()
    assert "ANTHROPIC_API_KEY=sk-ant-test" in prefix


def test_env_prefix_empty_when_no_key():
    env = MagicMock()
    agent = EnvironmentCodingAgent("codex", env, {})
    prefix = agent._build_env_prefix()
    assert prefix == ""


# ── Run method ────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_environment_agent_run_writes_prompt_and_runs():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(
        stdout="Agent output",
        stderr="",
        exit_code=0,
    )
    env.working_dir = "/workspace"

    agent = EnvironmentCodingAgent("codex", env, {})
    result = await agent.run("Fix the bug", "/workspace")

    env.write_file.assert_called_once_with("_prompt.md", "Fix the bug")
    env.run_command.assert_called_once()
    assert result.output == "Agent output"


@pytest.mark.asyncio
async def test_environment_agent_run_includes_stderr_on_error():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(
        stdout="partial output",
        stderr="error details",
        exit_code=1,
    )
    env.working_dir = "/workspace"

    agent = EnvironmentCodingAgent("codex", env, {})
    result = await agent.run("Fix the bug", "/workspace")

    assert "partial output" in result.output
    assert "error details" in result.output

import pytest
from unittest.mock import AsyncMock, MagicMock

from src.coding_agents.types import CodingAgent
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
    assert "--dangerously-bypass-approvals-and-sandbox" in cmd
    assert "--skip-git-repo-check" in cmd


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
    assert "--max-turns" in cmd
    assert "--max-budget-usd" in cmd
    assert "--output-format json" in cmd
    assert "--model sonnet" in cmd  # default model


def test_build_command_claude_with_custom_settings():
    env = MagicMock()
    agent = EnvironmentCodingAgent("claude_code", env, {
        "model": "opus",
        "max_turns": 50,
        "budget_usd": 10.0,
    })
    cmd = agent._build_command()
    assert "--model opus" in cmd
    assert "--max-turns 50" in cmd
    assert "--max-budget-usd 10.0" in cmd


def test_build_command_opencode():
    env = MagicMock()
    agent = EnvironmentCodingAgent("opencode", env, {})
    cmd = agent._build_command()
    assert "opencode run" in cmd


def test_build_command_opencode_with_provider():
    env = MagicMock()
    agent = EnvironmentCodingAgent("opencode", env, {
        "model": "gpt-4",
        "provider": "openai",
    })
    cmd = agent._build_command()
    assert "-m openai/gpt-4" in cmd


def test_build_command_unknown_raises():
    env = MagicMock()
    agent = EnvironmentCodingAgent("unknown", env, {})
    with pytest.raises(ValueError, match="Unknown agent backend"):
        agent._build_command()


# ── MCP config in commands ───────────────────────────────────────────

def test_build_command_claude_with_mcp():
    env = MagicMock()
    agent = EnvironmentCodingAgent("claude_code", env, {}, mcp_config_path="_mcp.json")
    cmd = agent._build_command()
    assert "--mcp-config _mcp.json" in cmd


def test_build_command_claude_without_mcp():
    env = MagicMock()
    agent = EnvironmentCodingAgent("claude_code", env, {}, mcp_config_path=None)
    cmd = agent._build_command()
    assert "--mcp-config" not in cmd


def test_build_command_codex_no_mcp_flag():
    """Codex uses .codex/config.toml for MCP, not a CLI flag."""
    env = MagicMock()
    agent = EnvironmentCodingAgent("codex", env, {}, mcp_config_path="_mcp.json")
    cmd = agent._build_command()
    # Codex doesn't use --mcp-config flag — it reads from .codex/config.toml
    assert "--mcp-config" not in cmd


def test_build_command_opencode_no_mcp_flag():
    """OpenCode uses .opencode/config.json for MCP, not a CLI flag."""
    env = MagicMock()
    agent = EnvironmentCodingAgent("opencode", env, {}, mcp_config_path="_mcp.json")
    cmd = agent._build_command()
    assert "--mcp-config" not in cmd


# ── Resume command building ──────────────────────────────────────────

def test_build_resume_command_claude():
    env = MagicMock()
    agent = EnvironmentCodingAgent(
        "claude_code", env, {},
        resume_session_id="sess-abc-123",
    )
    cmd = agent._build_resume_command()
    assert "--resume sess-abc-123" in cmd
    assert "claude -p" in cmd
    assert "--output-format json" in cmd


def test_build_resume_command_claude_with_mcp():
    env = MagicMock()
    agent = EnvironmentCodingAgent(
        "claude_code", env, {},
        mcp_config_path="_mcp.json",
        resume_session_id="sess-abc-123",
    )
    cmd = agent._build_resume_command()
    assert "--resume sess-abc-123" in cmd
    assert "--mcp-config _mcp.json" in cmd


def test_build_resume_command_codex():
    env = MagicMock()
    agent = EnvironmentCodingAgent(
        "codex", env, {},
        resume_session_id="sess-codex-456",
    )
    cmd = agent._build_resume_command()
    assert "codex exec resume sess-codex-456" in cmd


def test_build_resume_command_opencode():
    env = MagicMock()
    agent = EnvironmentCodingAgent(
        "opencode", env, {},
        resume_session_id="sess-oc-789",
    )
    cmd = agent._build_resume_command()
    assert "--session sess-oc-789" in cmd
    assert "opencode run" in cmd


def test_build_resume_command_mock():
    env = MagicMock()
    agent = EnvironmentCodingAgent(
        "mock", env, {},
        resume_session_id="sess-mock",
    )
    cmd = agent._build_resume_command()
    assert "Mock agent resuming" in cmd


def test_build_resume_command_unknown_raises():
    env = MagicMock()
    agent = EnvironmentCodingAgent(
        "unknown", env, {},
        resume_session_id="sess-x",
    )
    with pytest.raises(ValueError, match="Unknown agent backend"):
        agent._build_resume_command()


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


# ── Instruction file writing ─────────────────────────────────────────

@pytest.mark.asyncio
async def test_write_instruction_files_claude():
    env = AsyncMock()
    agent = EnvironmentCodingAgent("claude_code", env, {})
    await agent._write_instruction_files()

    # Should write CLAUDE.md
    env.write_file.assert_called_once()
    written_path = env.write_file.call_args[0][0]
    assert written_path == "CLAUDE.md"
    content = env.write_file.call_args[0][1]
    assert "Developer Environment Guide" in content
    assert "Explore Your Environment" in content


@pytest.mark.asyncio
async def test_write_instruction_files_codex():
    env = AsyncMock()
    agent = EnvironmentCodingAgent("codex", env, {})
    await agent._write_instruction_files()

    env.write_file.assert_called_once()
    written_path = env.write_file.call_args[0][0]
    assert written_path == "AGENTS.md"


@pytest.mark.asyncio
async def test_write_instruction_files_with_repo_profiles():
    env = AsyncMock()
    profiles = {
        "org/frontend": {
            "tech_stack": ["TypeScript", "React"],
            "test_command": "npm test",
            "lint_command": "npm run lint",
            "key_directories": {"src/components": "React components"},
            "purpose": "Customer-facing web app",
        }
    }
    agent = EnvironmentCodingAgent("claude_code", env, {}, repo_profiles=profiles)
    await agent._write_instruction_files()

    content = env.write_file.call_args[0][1]
    assert "org/frontend" in content
    assert "TypeScript" in content
    assert "React" in content
    assert "`npm test`" in content
    assert "`npm run lint`" in content
    assert "Customer-facing web app" in content


@pytest.mark.asyncio
async def test_write_instruction_files_mock_skips():
    env = AsyncMock()
    agent = EnvironmentCodingAgent("mock", env, {})
    await agent._write_instruction_files()
    # Mock backend shouldn't write instruction files
    env.write_file.assert_not_called()


@pytest.mark.asyncio
async def test_write_instruction_files_with_mcp_mentions_browser():
    env = AsyncMock()
    agent = EnvironmentCodingAgent("claude_code", env, {}, mcp_config_path="_mcp.json")
    await agent._write_instruction_files()

    content = env.write_file.call_args[0][1]
    assert "Browser Tools" in content
    assert "Playwright" in content


@pytest.mark.asyncio
async def test_write_instruction_files_without_mcp_no_browser_mention():
    env = AsyncMock()
    agent = EnvironmentCodingAgent("claude_code", env, {}, mcp_config_path=None)
    await agent._write_instruction_files()

    content = env.write_file.call_args[0][1]
    assert "Browser Tools" not in content


@pytest.mark.asyncio
async def test_write_instruction_files_codex_with_mcp_writes_config_toml():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(exit_code=0)
    agent = EnvironmentCodingAgent("codex", env, {}, mcp_config_path="_mcp.json")
    await agent._write_instruction_files()

    # Should write AGENTS.md + .codex/config.toml
    write_paths = [c[0][0] for c in env.write_file.call_args_list]
    assert "AGENTS.md" in write_paths
    assert ".codex/config.toml" in write_paths


@pytest.mark.asyncio
async def test_write_instruction_files_opencode_with_mcp_writes_config_json():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(exit_code=0)
    agent = EnvironmentCodingAgent("opencode", env, {}, mcp_config_path="_mcp.json")
    await agent._write_instruction_files()

    write_paths = [c[0][0] for c in env.write_file.call_args_list]
    assert "CLAUDE.md" in write_paths
    assert ".opencode/config.json" in write_paths


# ── Run method ────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_environment_agent_run_writes_instruction_and_prompt():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(
        stdout="Agent output",
        stderr="",
        exit_code=0,
    )
    env.working_dir = "/workspace"

    agent = EnvironmentCodingAgent("codex", env, {})
    result = await agent.run("Fix the bug", "/workspace")

    # Should write AGENTS.md (for codex) then _prompt.md
    assert env.write_file.call_count == 2
    write_calls = env.write_file.call_args_list
    assert write_calls[0][0][0] == "AGENTS.md"
    assert write_calls[1][0][0] == "_prompt.md"
    assert write_calls[1][0][1] == "Fix the bug"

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


@pytest.mark.asyncio
async def test_environment_agent_run_resume_skips_instruction_files():
    """When resuming, instruction files should NOT be rewritten."""
    env = AsyncMock()
    env.run_command.return_value = MagicMock(
        stdout="Resumed output",
        stderr="",
        exit_code=0,
    )
    env.working_dir = "/workspace"

    agent = EnvironmentCodingAgent(
        "claude_code", env, {},
        resume_session_id="sess-abc-123",
    )
    result = await agent.run("Continue working", "/workspace")

    # Should only write _prompt.md (no CLAUDE.md)
    assert env.write_file.call_count == 1
    assert env.write_file.call_args[0][0] == "_prompt.md"

    # Command should include --resume
    cmd = env.run_command.call_args[0][0]
    assert "--resume sess-abc-123" in cmd
    assert result.output == "Resumed output"


# ── Backend ID property ──────────────────────────────────────────────

def test_backend_id_property():
    env = MagicMock()
    agent = EnvironmentCodingAgent("claude_code", env, {})
    assert agent.backend_id == "claude_code"


# ── Repo profile section building ────────────────────────────────────

def test_build_repo_profile_section_empty():
    env = MagicMock()
    agent = EnvironmentCodingAgent("claude_code", env, {})
    section = agent._build_repo_profile_section()
    assert section == ""


def test_build_repo_profile_section_with_data():
    env = MagicMock()
    profiles = {
        "org/api": {
            "tech_stack": ["Python", "FastAPI"],
            "test_command": "pytest tests/",
            "lint_command": "ruff check .",
            "build_command": None,
            "key_directories": {"src/routes": "API endpoints"},
            "entry_points": ["src/main.py"],
            "purpose": "Backend API service",
        }
    }
    agent = EnvironmentCodingAgent("claude_code", env, {}, repo_profiles=profiles)
    section = agent._build_repo_profile_section()

    assert "org/api" in section
    assert "Python" in section
    assert "FastAPI" in section
    assert "`pytest tests/`" in section
    assert "`ruff check .`" in section
    assert "`src/routes`" in section
    assert "Backend API service" in section
    assert "`src/main.py`" in section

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
    assert "--output-format stream-json" in cmd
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
    assert '--title "ticket-task"' in cmd
    assert "--print-logs" in cmd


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
    assert "--output-format stream-json" in cmd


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


# ── Agent credential writing ─────────────────────────────────────────

@pytest.mark.asyncio
async def test_write_agent_credentials_codex():
    env = AsyncMock()
    env.read_file.return_value = ""
    env.run_command.return_value = MagicMock(exit_code=0)
    agent = EnvironmentCodingAgent("codex", env, {"apiKey": "sk-test"})
    await agent._write_agent_credentials()
    cmd = env.run_command.call_args[0][0]
    assert "codex login --with-api-key" in cmd
    assert "sk-test" not in cmd
    env.write_file.assert_any_call(".ttpr-codex-api-key", "sk-test")


@pytest.mark.asyncio
async def test_write_agent_credentials_claude():
    env = AsyncMock()
    env.read_file.return_value = "export PATH=/usr/local/bin:$PATH\n"
    env.run_command.return_value = MagicMock(exit_code=0)
    agent = EnvironmentCodingAgent("claude_code", env, {"apiKey": "sk-ant-test"})
    await agent._write_agent_credentials()
    env.write_file.assert_any_call(
        ".ttpr-agent-secrets.sh",
        "export ANTHROPIC_API_KEY=sk-ant-test\n",
    )
    env.write_file.assert_any_call(
        ".env.agent",
        "export PATH=/usr/local/bin:$PATH\n"
        "test -f .ttpr-agent-secrets.sh && source .ttpr-agent-secrets.sh\n",
    )
    env.run_command.assert_called_once_with("chmod 600 .ttpr-agent-secrets.sh")


@pytest.mark.asyncio
async def test_write_agent_credentials_claude_oauth():
    """OAuth auth: should write CLAUDE_CODE_OAUTH_TOKEN, unset ANTHROPIC_API_KEY, create onboarding file."""
    env = AsyncMock()
    env.read_file.return_value = ""
    env.run_command.return_value = MagicMock(exit_code=0)
    agent = EnvironmentCodingAgent("claude_code", env, {
        "authMethod": "oauth",
        "accessToken": "sk-ant-oat01-test-token",
        "refreshToken": "sk-ant-ort01-test-refresh",
    })
    await agent._write_agent_credentials()

    env.write_file.assert_any_call(
        ".ttpr-agent-secrets.sh",
        "export CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-test-token\nunset ANTHROPIC_API_KEY\n",
    )
    env.write_file.assert_any_call(
        ".env.agent",
        "test -f .ttpr-agent-secrets.sh && source .ttpr-agent-secrets.sh\n",
    )

    assert env.run_command.call_count == 2
    assert env.run_command.call_args_list[0][0][0] == "chmod 600 .ttpr-agent-secrets.sh"
    onboarding_cmd = env.run_command.call_args_list[1][0][0]
    assert "~/.claude.json" in onboarding_cmd
    assert "hasCompletedOnboarding" in onboarding_cmd


@pytest.mark.asyncio
async def test_write_agent_credentials_noop_when_no_key():
    env = AsyncMock()
    agent = EnvironmentCodingAgent("codex", env, {})
    await agent._write_agent_credentials()
    env.run_command.assert_not_called()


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
async def test_write_instruction_files_opencode_writes_agents_md_and_config():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(exit_code=0)
    agent = EnvironmentCodingAgent("opencode", env, {}, mcp_config_path="_mcp.json")
    await agent._write_instruction_files()

    write_paths = [c[0][0] for c in env.write_file.call_args_list]
    assert "AGENTS.md" in write_paths
    assert ".opencode/config.json" in write_paths

    # Config should include permission: allow (no mcpServers — OpenCode may hang on them)
    config_calls = [c for c in env.write_file.call_args_list if c[0][0] == ".opencode/config.json"]
    import json
    config = json.loads(config_calls[0][0][1])
    assert config["permission"] == "allow"
    assert "mcpServers" not in config


@pytest.mark.asyncio
async def test_write_instruction_files_opencode_without_mcp_still_writes_config():
    """OpenCode always needs config.json for permission: allow, even without MCP."""
    env = AsyncMock()
    env.run_command.return_value = MagicMock(exit_code=0)
    agent = EnvironmentCodingAgent("opencode", env, {})
    await agent._write_instruction_files()

    write_paths = [c[0][0] for c in env.write_file.call_args_list]
    assert "AGENTS.md" in write_paths
    assert ".opencode/config.json" in write_paths

    config_calls = [c for c in env.write_file.call_args_list if c[0][0] == ".opencode/config.json"]
    import json
    config = json.loads(config_calls[0][0][1])
    assert config["permission"] == "allow"
    assert "mcpServers" not in config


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
    write_calls = env.write_file.call_args_list
    write_paths = [c[0][0] for c in write_calls]
    assert "AGENTS.md" in write_paths
    assert "_prompt.md" in write_paths
    prompt_call = [c for c in write_calls if c[0][0] == "_prompt.md"][0]
    assert prompt_call[0][1] == "Fix the bug"

    # run_command is called for the agent execution (no credentials = no creds write)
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

    # The execution command should include --resume
    run_calls = env.run_command.call_args_list
    exec_cmd = run_calls[-1][0][0]  # Last run_command call is the agent exec
    assert "--resume sess-abc-123" in exec_cmd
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

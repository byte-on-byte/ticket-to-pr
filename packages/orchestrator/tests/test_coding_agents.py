import asyncio
import pytest
from unittest.mock import AsyncMock, patch, MagicMock

from src.coding_agents.types import CodingAgent, CodingAgentResult
from src.coding_agents.claude_backend import ClaudeBackend
from src.coding_agents.codex_backend import CodexBackend
from src.coding_agents.opencode_backend import OpenCodeBackend
from src.coding_agents.factory import get_coding_agent


# ── All backends implement CodingAgent ──────────────────────────────────

def test_claude_backend_is_coding_agent():
    assert issubclass(ClaudeBackend, CodingAgent)


def test_codex_backend_is_coding_agent():
    assert issubclass(CodexBackend, CodingAgent)


def test_opencode_backend_is_coding_agent():
    assert issubclass(OpenCodeBackend, CodingAgent)


# ── Codex backend ───────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_codex_backend_uses_oauth_when_no_api_key():
    """When codex_api_key is empty, OPENAI_API_KEY is stripped so Codex uses OAuth."""
    mock_proc = AsyncMock()
    mock_proc.communicate.return_value = (b"Changes applied", b"")
    mock_proc.returncode = 0

    fake_env = {"OPENAI_API_KEY": "sk-should-be-stripped", "PATH": "/usr/bin"}

    with (
        patch("asyncio.create_subprocess_exec", return_value=mock_proc) as mock_exec,
        patch("src.coding_agents.codex_backend.settings") as mock_settings,
        patch.dict("os.environ", fake_env, clear=True),
    ):
        mock_settings.codex_api_key = ""
        mock_settings.codex_model = ""
        backend = CodexBackend()
        result = await backend.run("fix the bug", "/tmp/workspace")

    # Verify OPENAI_API_KEY was removed from the env passed to subprocess
    call_kwargs = mock_exec.call_args
    passed_env = call_kwargs.kwargs["env"]
    assert "OPENAI_API_KEY" not in passed_env
    assert passed_env["PATH"] == "/usr/bin"
    assert result.output == "Changes applied"


@pytest.mark.asyncio
async def test_codex_backend_injects_api_key_when_configured():
    """When codex_api_key is set, it's injected as OPENAI_API_KEY."""
    mock_proc = AsyncMock()
    mock_proc.communicate.return_value = (b"Done", b"")
    mock_proc.returncode = 0

    with (
        patch("asyncio.create_subprocess_exec", return_value=mock_proc) as mock_exec,
        patch("src.coding_agents.codex_backend.settings") as mock_settings,
        patch.dict("os.environ", {"OPENAI_API_KEY": "sk-old"}, clear=True),
    ):
        mock_settings.codex_api_key = "sk-tenant-key"
        mock_settings.codex_model = ""
        backend = CodexBackend()
        await backend.run("fix the bug", "/tmp/workspace")

    passed_env = mock_exec.call_args.kwargs["env"]
    assert passed_env["OPENAI_API_KEY"] == "sk-tenant-key"


@pytest.mark.asyncio
async def test_codex_backend_passes_model_flag():
    mock_proc = AsyncMock()
    mock_proc.communicate.return_value = (b"Done", b"")
    mock_proc.returncode = 0

    with (
        patch("asyncio.create_subprocess_exec", return_value=mock_proc) as mock_exec,
        patch("src.coding_agents.codex_backend.settings") as mock_settings,
        patch.dict("os.environ", {}, clear=True),
    ):
        mock_settings.codex_api_key = ""
        mock_settings.codex_model = "o3"
        backend = CodexBackend()
        result = await backend.run("fix the bug", "/tmp/workspace")

    mock_exec.assert_called_once_with(
        "codex", "exec", "fix the bug",
        "--full-auto",
        "--sandbox", "danger-full-access",
        "--skip-git-repo-check",
        "--model", "o3",
        cwd="/tmp/workspace",
        env=mock_exec.call_args.kwargs["env"],
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    assert result.output == "Done"


@pytest.mark.asyncio
async def test_codex_backend_raises_on_nonzero_exit():
    mock_proc = AsyncMock()
    mock_proc.communicate.return_value = (b"", b"error occurred")
    mock_proc.returncode = 1

    with (
        patch("asyncio.create_subprocess_exec", return_value=mock_proc),
        patch("src.coding_agents.codex_backend.settings") as mock_settings,
        patch.dict("os.environ", {}, clear=True),
    ):
        mock_settings.codex_api_key = ""
        mock_settings.codex_model = ""
        backend = CodexBackend()
        with pytest.raises(RuntimeError, match="Codex exited with code 1"):
            await backend.run("fix the bug", "/tmp/workspace")


# ── OpenCode backend ────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_opencode_backend_passes_model_flag():
    mock_proc = AsyncMock()
    mock_proc.communicate.return_value = (b"Done", b"")
    mock_proc.returncode = 0

    with (
        patch("asyncio.create_subprocess_exec", return_value=mock_proc) as mock_exec,
        patch("src.coding_agents.opencode_backend.settings") as mock_settings,
    ):
        mock_settings.opencode_model = "gpt-4.1"
        backend = OpenCodeBackend()
        result = await backend.run("fix it", "/tmp/workspace")

    mock_exec.assert_called_once_with(
        "opencode", "run", "fix it",
        "--model", "gpt-4.1",
        cwd="/tmp/workspace",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    assert result.output == "Done"


@pytest.mark.asyncio
async def test_opencode_backend_no_model_flag_when_empty():
    mock_proc = AsyncMock()
    mock_proc.communicate.return_value = (b"Done", b"")
    mock_proc.returncode = 0

    with (
        patch("asyncio.create_subprocess_exec", return_value=mock_proc) as mock_exec,
        patch("src.coding_agents.opencode_backend.settings") as mock_settings,
    ):
        mock_settings.opencode_model = ""
        backend = OpenCodeBackend()
        await backend.run("fix it", "/tmp/workspace")

    mock_exec.assert_called_once_with(
        "opencode", "run", "fix it",
        cwd="/tmp/workspace",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )


# ── Factory ─────────────────────────────────────────────────────────────

def test_factory_returns_codex_by_default():
    with patch("src.coding_agents.factory.settings") as mock_settings:
        mock_settings.coding_agent = "codex"
        agent = get_coding_agent()
    assert isinstance(agent, CodexBackend)


def test_factory_returns_claude():
    with patch("src.coding_agents.factory.settings") as mock_settings:
        mock_settings.coding_agent = "claude"
        agent = get_coding_agent()
    assert isinstance(agent, ClaudeBackend)


def test_factory_returns_opencode():
    with patch("src.coding_agents.factory.settings") as mock_settings:
        mock_settings.coding_agent = "opencode"
        agent = get_coding_agent()
    assert isinstance(agent, OpenCodeBackend)


def test_factory_defaults_to_codex_for_unknown():
    with patch("src.coding_agents.factory.settings") as mock_settings:
        mock_settings.coding_agent = "unknown-thing"
        agent = get_coding_agent()
    assert isinstance(agent, CodexBackend)

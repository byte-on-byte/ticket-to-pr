import json
import pytest
from unittest.mock import AsyncMock, MagicMock

from src.mcp.lifecycle import MCPLifecycleManager, _MCP_CONFIG, _MCP_CONFIG_FILENAME


# ── Setup succeeds when npx is available ─────────────────────────────

@pytest.mark.asyncio
async def test_setup_writes_config_when_npx_available():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(exit_code=0, stdout="/usr/local/bin/npx", stderr="")

    manager = MCPLifecycleManager(env)
    result = await manager.setup()

    assert result == _MCP_CONFIG_FILENAME
    # Should have probed for npx, then written config
    assert env.run_command.call_count == 1
    env.write_file.assert_called_once()
    written_path = env.write_file.call_args[0][0]
    written_content = env.write_file.call_args[0][1]
    assert written_path == _MCP_CONFIG_FILENAME
    config = json.loads(written_content)
    assert "mcpServers" in config
    assert "playwright" in config["mcpServers"]


# ── Setup returns None when npx is not available ─────────────────────

@pytest.mark.asyncio
async def test_setup_returns_none_when_no_npx():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(exit_code=1, stdout="", stderr="")

    manager = MCPLifecycleManager(env)
    result = await manager.setup()

    assert result is None
    env.write_file.assert_not_called()


# ── Setup returns None when probe command raises ─────────────────────

@pytest.mark.asyncio
async def test_setup_returns_none_when_probe_raises():
    env = AsyncMock()
    env.run_command.side_effect = Exception("connection failed")

    manager = MCPLifecycleManager(env)
    result = await manager.setup()

    assert result is None
    env.write_file.assert_not_called()


# ── Config JSON structure is valid ───────────────────────────────────

def test_mcp_config_structure():
    assert "mcpServers" in _MCP_CONFIG
    playwright = _MCP_CONFIG["mcpServers"]["playwright"]
    assert playwright["command"] == "npx"
    assert "--headless" in playwright["args"]
    assert "@playwright/mcp" in playwright["args"]


# ── Cleanup removes config file ─────────────────────────────────────

@pytest.mark.asyncio
async def test_cleanup_removes_config_file():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(exit_code=0, stdout="/usr/local/bin/npx", stderr="")

    manager = MCPLifecycleManager(env)
    await manager.setup()

    # Reset mock to track cleanup call
    env.run_command.reset_mock()
    await manager.cleanup()

    env.run_command.assert_called_once()
    rm_cmd = env.run_command.call_args[0][0]
    assert "rm" in rm_cmd
    assert _MCP_CONFIG_FILENAME in rm_cmd


# ── Cleanup is safe when no config was written ───────────────────────

@pytest.mark.asyncio
async def test_cleanup_noop_when_no_config():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(exit_code=1, stdout="", stderr="")

    manager = MCPLifecycleManager(env)
    await manager.setup()  # Returns None — no config

    env.run_command.reset_mock()
    await manager.cleanup()

    # Should not attempt to remove anything
    env.run_command.assert_not_called()


# ── Cleanup swallows errors ──────────────────────────────────────────

@pytest.mark.asyncio
async def test_cleanup_swallows_errors():
    env = AsyncMock()
    env.run_command.return_value = MagicMock(exit_code=0, stdout="/usr/local/bin/npx", stderr="")

    manager = MCPLifecycleManager(env)
    await manager.setup()

    # Make cleanup rm fail
    env.run_command.side_effect = Exception("rm failed")
    await manager.cleanup()  # Should not raise

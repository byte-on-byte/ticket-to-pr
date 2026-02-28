"""MCP lifecycle manager — sets up @playwright/mcp for browser automation.

Probes the environment for Node.js/npx availability, writes the MCP config
file, and cleans up afterward. If Node.js is unavailable, MCP is silently
skipped (the agent still has Bash + curl).
"""

from __future__ import annotations

import json

from src.environments.types import DevEnvironment
from src.shared.logger import logger

_MCP_CONFIG_FILENAME = "_mcp.json"

_MCP_CONFIG = {
    "mcpServers": {
        "playwright": {
            "command": "npx",
            "args": ["-y", "@playwright/mcp", "--headless"],
        }
    }
}


class MCPLifecycleManager:
    """Manages the MCP server lifecycle within a DevEnvironment."""

    def __init__(self, env: DevEnvironment) -> None:
        self._env = env
        self._config_path: str | None = None

    async def setup(self) -> str | None:
        """Probe for npx and write MCP config. Returns config path or None."""
        log = logger.bind(component="mcp_lifecycle")

        if not await self._probe_environment():
            log.info("npx not available — skipping MCP setup")
            return None

        self._config_path = await self._write_config()
        log.info("MCP config written", path=self._config_path)
        return self._config_path

    async def cleanup(self) -> None:
        """Remove MCP config file if it was written."""
        if self._config_path:
            try:
                await self._env.run_command(f"rm -f {_MCP_CONFIG_FILENAME}")
            except Exception:
                pass  # Best-effort cleanup
            self._config_path = None

    async def _probe_environment(self) -> bool:
        """Check whether npx is available in the environment."""
        try:
            result = await self._env.run_command("which npx", timeout=10)
            return result.exit_code == 0
        except Exception:
            return False

    async def _write_config(self) -> str:
        """Write the MCP JSON config file to the workspace."""
        content = json.dumps(_MCP_CONFIG, indent=2)
        await self._env.write_file(_MCP_CONFIG_FILENAME, content)
        return _MCP_CONFIG_FILENAME

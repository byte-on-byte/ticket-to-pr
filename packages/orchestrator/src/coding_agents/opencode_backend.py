from __future__ import annotations

import asyncio
import os

from src.coding_agents.types import CodingAgent, CodingAgentResult
from src.config import settings
from src.shared.logger import logger


class OpenCodeBackend(CodingAgent):
    def __init__(self, api_key: str = "", provider: str = "", model: str = "") -> None:
        self._api_key = api_key
        self._provider = provider
        self._model = model

    async def run(self, prompt: str, working_dir: str) -> CodingAgentResult:
        log = logger.bind(backend="opencode")
        log.info("Starting OpenCode CLI agent", cwd=working_dir)

        cmd: list[str] = ["opencode", "run", prompt]

        model = self._model or settings.opencode_model
        if model:
            cmd.extend(["--model", model])

        env = os.environ.copy()
        if self._api_key:
            # Inject the appropriate env var based on provider
            provider = self._provider or "copilot"
            if provider == "openai":
                env["OPENAI_API_KEY"] = self._api_key
            elif provider == "anthropic":
                env["ANTHROPIC_API_KEY"] = self._api_key
            else:
                # Default: set as generic key
                env["OPENCODE_API_KEY"] = self._api_key

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=working_dir,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        stdout, stderr = await proc.communicate()

        if stderr:
            log.warning("OpenCode stderr output", stderr=stderr.decode())

        if proc.returncode != 0:
            raise RuntimeError(
                f"OpenCode exited with code {proc.returncode}: {stderr.decode()}"
            )

        return CodingAgentResult(output=stdout.decode())

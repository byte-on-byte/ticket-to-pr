from __future__ import annotations

import asyncio

from src.coding_agents.types import CodingAgent, CodingAgentResult
from src.config import settings
from src.shared.logger import logger


class OpenCodeBackend(CodingAgent):
    async def run(self, prompt: str, working_dir: str) -> CodingAgentResult:
        log = logger.bind(backend="opencode")
        log.info("Starting OpenCode CLI agent", cwd=working_dir)

        cmd: list[str] = ["opencode", "run", prompt]
        if settings.opencode_model:
            cmd.extend(["--model", settings.opencode_model])

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=working_dir,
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

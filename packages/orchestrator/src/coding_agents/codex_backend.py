from __future__ import annotations

import asyncio
import os

from src.coding_agents.types import CodingAgent, CodingAgentResult
from src.config import settings
from src.shared.logger import logger


class CodexBackend(CodingAgent):
    async def run(self, prompt: str, working_dir: str) -> CodingAgentResult:
        log = logger.bind(backend="codex")
        log.info("Starting Codex CLI agent", cwd=working_dir)

        cmd: list[str] = [
            "codex", "exec", prompt,
            "--full-auto",
            "--sandbox", "danger-full-access",
            "--skip-git-repo-check",
        ]
        if settings.codex_model:
            cmd.extend(["--model", settings.codex_model])

        # Build subprocess env: if no codex-specific API key is configured,
        # strip OPENAI_API_KEY so Codex falls back to OAuth tokens.
        env = os.environ.copy()
        if settings.codex_api_key:
            env["OPENAI_API_KEY"] = settings.codex_api_key
        else:
            env.pop("OPENAI_API_KEY", None)

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=working_dir,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        stdout, stderr = await proc.communicate()

        if stderr:
            log.warning("Codex stderr output", stderr=stderr.decode())

        if proc.returncode != 0:
            raise RuntimeError(
                f"Codex exited with code {proc.returncode}: {stderr.decode()}"
            )

        return CodingAgentResult(output=stdout.decode())

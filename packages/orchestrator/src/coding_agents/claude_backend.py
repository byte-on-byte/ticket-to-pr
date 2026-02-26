from __future__ import annotations

import os

from src.coding_agents.types import CodingAgent, CodingAgentResult
from src.shared.logger import logger


class ClaudeBackend(CodingAgent):
    def __init__(self, api_key: str = "", model: str = "") -> None:
        self._api_key = api_key
        self._model = model

    async def run(self, prompt: str, working_dir: str) -> CodingAgentResult:
        from claude_agent_sdk import query, ClaudeAgentOptions

        log = logger.bind(backend="claude")
        log.info("Starting Claude Code agent", cwd=working_dir)

        # Inject API key into environment if provided
        if self._api_key:
            os.environ["ANTHROPIC_API_KEY"] = self._api_key

        output_parts: list[str] = []

        options = ClaudeAgentOptions(
            cwd=working_dir,
            allowed_tools=[
                "Read", "Edit", "Write", "Glob", "Grep", "Bash",
            ],
        )
        if self._model:
            options.model = self._model

        async for message in query(
            prompt=prompt,
            options=options,
        ):
            if hasattr(message, "content"):
                if isinstance(message.content, str):
                    output_parts.append(message.content)
                elif isinstance(message.content, list):
                    for block in message.content:
                        if hasattr(block, "text"):
                            output_parts.append(block.text)

        return CodingAgentResult(output="\n".join(output_parts))

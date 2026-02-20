from __future__ import annotations

from src.coding_agents.types import CodingAgent, CodingAgentResult
from src.shared.logger import logger


class ClaudeBackend(CodingAgent):
    async def run(self, prompt: str, working_dir: str) -> CodingAgentResult:
        from claude_agent_sdk import query, ClaudeAgentOptions

        log = logger.bind(backend="claude")
        log.info("Starting Claude Code agent", cwd=working_dir)

        output_parts: list[str] = []

        async for message in query(
            prompt=prompt,
            options=ClaudeAgentOptions(
                cwd=working_dir,
                allowed_tools=[
                    "Read", "Edit", "Write", "Glob", "Grep", "Bash",
                ],
            ),
        ):
            if hasattr(message, "content"):
                if isinstance(message.content, str):
                    output_parts.append(message.content)
                elif isinstance(message.content, list):
                    for block in message.content:
                        if hasattr(block, "text"):
                            output_parts.append(block.text)

        return CodingAgentResult(output="\n".join(output_parts))

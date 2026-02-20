from src.config import settings
from src.coding_agents.types import CodingAgent


def get_coding_agent() -> CodingAgent:
    backend = settings.coding_agent

    if backend == "claude":
        from src.coding_agents.claude_backend import ClaudeBackend
        return ClaudeBackend()

    if backend == "opencode":
        from src.coding_agents.opencode_backend import OpenCodeBackend
        return OpenCodeBackend()

    # Default: codex
    from src.coding_agents.codex_backend import CodexBackend
    return CodexBackend()

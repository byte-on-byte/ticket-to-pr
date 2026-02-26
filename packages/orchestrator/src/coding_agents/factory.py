from src.config import settings
from src.coding_agents.types import CodingAgent


def get_coding_agent(backend: str | None = None, credentials: dict | None = None) -> CodingAgent:
    """Create a coding agent backend.

    Args:
        backend: Agent identifier ("codex", "claude", "claude_code", "opencode").
                 Falls back to settings.coding_agent if not provided.
        credentials: Per-tenant credentials dict. Falls back to global env vars.
    """
    if backend is None:
        backend = settings.coding_agent

    creds = credentials or {}

    if backend in ("claude", "claude_code"):
        from src.coding_agents.claude_backend import ClaudeBackend
        return ClaudeBackend(
            api_key=creds.get("apiKey", ""),
            model=creds.get("model", ""),
        )

    if backend == "opencode":
        from src.coding_agents.opencode_backend import OpenCodeBackend
        return OpenCodeBackend(
            api_key=creds.get("apiKey", ""),
            provider=creds.get("provider", ""),
            model=creds.get("model", ""),
        )

    # Default: codex
    from src.coding_agents.codex_backend import CodexBackend
    return CodexBackend(
        api_key=creds.get("apiKey", ""),
        model=creds.get("model", ""),
    )

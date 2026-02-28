from __future__ import annotations

from src.coding_agents.types import CodingAgent, CodingAgentResult
from src.environments.types import DevEnvironment
from src.shared.logger import logger


class EnvironmentCodingAgent(CodingAgent):
    """Runs a coding agent CLI inside a DevEnvironment.

    Instead of running the agent locally and collecting diffs,
    this writes the prompt to a file and runs the agent CLI
    inside the environment. The agent commits, pushes, and
    creates PRs directly.
    """

    def __init__(
        self,
        backend_id: str,
        environment: DevEnvironment,
        credentials: dict,
    ) -> None:
        self._backend_id = backend_id
        self._env = environment
        self._credentials = credentials

    async def run(self, prompt: str, working_dir: str) -> CodingAgentResult:
        log = logger.bind(agent_backend=self._backend_id)

        # Write prompt to file to avoid shell escaping issues
        await self._env.write_file("_prompt.md", prompt)

        # Run any pre-auth setup the agent CLI needs
        await self._setup_auth()

        # Build agent CLI command
        cmd = self._build_command()

        # Build environment variable prefix
        env_prefix = self._build_env_prefix()

        full_cmd = f"{env_prefix}{cmd}"
        log.info("Running coding agent in environment", command_preview=cmd[:100])

        result = await self._env.run_command(full_cmd, timeout=1800)

        output = result.stdout
        if result.stderr and result.exit_code != 0:
            output += f"\n\nSTDERR:\n{result.stderr}"

        log.info(
            "Agent execution complete",
            exit_code=result.exit_code,
            output_length=len(output),
        )

        return CodingAgentResult(output=output)

    async def _setup_auth(self) -> None:
        """Run any pre-auth setup required by the agent CLI."""
        api_key = self._credentials.get("apiKey", "")
        if not api_key:
            return

        if self._backend_id in ("codex",):
            # Codex CLI requires explicit login; it does not read OPENAI_API_KEY directly
            result = await self._env.run_command(
                f'echo "{api_key}" | codex login --with-api-key 2>&1'
            )
            if result.exit_code != 0:
                logger.warning("Codex login failed", stderr=result.stderr[:200])

    def _build_command(self) -> str:
        """Build the agent CLI command based on backend."""
        if self._backend_id in ("codex",):
            model_flag = ""
            if self._credentials.get("model"):
                model_flag = f" --model {self._credentials['model']}"
            return (
                f'codex exec "$(cat _prompt.md)" '
                f'--dangerously-bypass-approvals-and-sandbox '
                f'--skip-git-repo-check{model_flag}'
            )

        if self._backend_id in ("claude", "claude_code"):
            model_flag = ""
            if self._credentials.get("model"):
                model_flag = f" --model {self._credentials['model']}"
            return (
                f'claude -p "$(cat _prompt.md)" '
                f'--allowedTools "Bash,Read,Write,Edit,Glob,Grep"'
                f'{model_flag}'
            )

        if self._backend_id == "opencode":
            model_flag = ""
            if self._credentials.get("model"):
                model_flag = f" --model {self._credentials['model']}"
            return f'opencode run "$(cat _prompt.md)"{model_flag}'

        if self._backend_id == "mock":
            # Mock agent for E2E testing — reads the prompt, writes a resolved _result.json
            return (
                'echo "Mock agent running..." && '
                'echo \'{"outcome": "resolved", "response": "This is a mock agent response. '
                'The footer copyright year should use new Date().getFullYear() instead of a hardcoded value."}\' '
                '> _result.json && echo "Mock agent done — wrote _result.json"'
            )

        raise ValueError(f"Unknown agent backend: {self._backend_id}")

    def _build_env_prefix(self) -> str:
        """Build env var exports to prepend to the command."""
        parts: list[str] = []

        api_key = self._credentials.get("apiKey", "")
        provider = self._credentials.get("provider", "")

        if self._backend_id in ("codex",) and api_key:
            parts.append(f"OPENAI_API_KEY={api_key}")

        elif self._backend_id in ("claude", "claude_code") and api_key:
            parts.append(f"ANTHROPIC_API_KEY={api_key}")

        elif self._backend_id == "opencode":
            if provider == "openai" and api_key:
                parts.append(f"OPENAI_API_KEY={api_key}")
            elif provider == "anthropic" and api_key:
                parts.append(f"ANTHROPIC_API_KEY={api_key}")
            elif api_key:
                parts.append(f"OPENCODE_API_KEY={api_key}")

        if not parts:
            return ""

        return " ".join(parts) + " "

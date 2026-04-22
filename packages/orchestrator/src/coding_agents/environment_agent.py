from __future__ import annotations

import json
import shlex
from collections.abc import Callable
from typing import Any

from src.coding_agents.stream_parser import StreamJsonParser
from src.coding_agents.types import CodingAgent, CodingAgentResult
from src.config import settings
from src.environments.types import DevEnvironment
from src.shared.logger import logger

# Template for CLAUDE.md / AGENTS.md — gives the agent persistent context
# about HOW to work in this environment.
_INSTRUCTION_FILE_TEMPLATE = """# Developer Environment Guide

## First: Explore Your Environment
Before working on any task, discover what tools and services are available:
- Run `which psql mysql redis-cli kubectl docker gh curl jq` to see available tools
- Run `docker compose ps` or `docker ps` to see running containers
- Run `env | grep -iE '(DATABASE|DB|POSTGRES|MYSQL|REDIS)'` to find DB connections
- Check `.env`, `docker-compose.yml` for service configuration
- Check `.github/workflows/` or `Jenkinsfile` for CI/CD config

Remember what you discover — use these tools throughout your work.

## Developer Workflow
1. **Investigate first** — understand root cause before writing code
   - Read relevant source files
   - Query databases if data-related
   - Check logs for error patterns
   - Check the UI if it's a visual issue
2. **Plan changes** — identify files to change, consider impact, check existing tests
3. **Make changes** — follow existing patterns, write tests
4. **Verify** — run tests ({test_command}), run linter ({lint_command}), build ({build_command})
5. **Create PR** — `gh pr create --draft` with investigation findings in the body

## Important
- Always write `_result.json` when done (the system reads this file)
- Use `git` for all version control operations (branch, commit, push)
- Use `gh` CLI for PR creation
{browser_tools_section}{repo_profile_section}{environment_profile_section}"""

_BROWSER_TOOLS_SECTION = """
## Browser Tools (MCP)
You have browser automation available via Playwright MCP. You can:
- Navigate to URLs and interact with web pages
- Click elements, fill forms, take screenshots
- Useful for verifying UI changes or checking web-based services
"""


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
        repo_profiles: dict[str, dict] | None = None,
        mcp_config_path: str | None = None,
        resume_session_id: str | None = None,
        tenant_environment_profiles: dict[str, dict] | None = None,
    ) -> None:
        self._backend_id = backend_id
        self._env = environment
        self._credentials = credentials
        self._repo_profiles = repo_profiles or {}
        self._mcp_config_path = mcp_config_path
        self._resume_session_id = resume_session_id
        self._tenant_env_profiles = tenant_environment_profiles or {}

    @property
    def backend_id(self) -> str:
        return self._backend_id

    async def run(
        self,
        prompt: str,
        working_dir: str,
        on_chunk: Callable[..., Any] | None = None,
    ) -> CodingAgentResult:
        log = logger.bind(agent_backend=self._backend_id)

        if self._resume_session_id:
            # Resume: skip instruction files (they already exist), use resume command
            await self._env.write_file("_prompt.md", prompt)
            cmd = self._build_resume_command()
        else:
            # Fresh run: write instruction files and prompt
            await self._write_instruction_files()
            await self._env.write_file("_prompt.md", prompt)
            cmd = self._build_command()

        # Write agent credentials to .env.agent (sourced by all env backends)
        await self._write_agent_credentials()

        # Wrap OpenCode with an external timeout as safety net — it may hang
        # after completing work (known issue: un-awaited loop, heartbeat, etc.)
        if self._backend_id == "opencode":
            cmd = self._wrap_with_timeout(cmd)

        full_cmd = cmd
        log.info("Running coding agent in environment", command_preview=cmd[:120])

        timeout = self._credentials.get("timeout", settings.agent_timeout_seconds)

        if on_chunk:
            # Streaming path — iterate chunks, forward to callback, accumulate output
            output_parts: list[str] = []
            use_parser = self._backend_id in ("claude", "claude_code")
            parser = StreamJsonParser() if use_parser else None

            async for chunk in self._env.run_command_streaming(full_cmd, timeout=timeout):
                output_parts.append(chunk.text)
                if parser:
                    for parsed in parser.feed(chunk.text):
                        try:
                            await on_chunk(parsed)
                        except Exception:
                            pass
                else:
                    try:
                        await on_chunk(chunk)
                    except Exception:
                        pass  # Never let callback errors halt the agent

            # Flush remaining parser buffer
            if parser:
                for parsed in parser.flush():
                    try:
                        await on_chunk(parsed)
                    except Exception:
                        pass

            output = "".join(output_parts)
        else:
            # Non-streaming path (original behavior)
            result = await self._env.run_command(full_cmd, timeout=timeout)

            output = result.stdout
            if result.stderr and result.exit_code != 0:
                output += f"\n\nSTDERR:\n{result.stderr}"

        log.info(
            "Agent execution complete",
            output_length=len(output),
        )

        metadata = parser.result_meta if (on_chunk and parser) else {}
        return CodingAgentResult(output=output, metadata=metadata)

    async def _write_instruction_files(self) -> None:
        """Write CLAUDE.md and AGENTS.md in the workspace for agent context."""
        log = logger.bind(agent_backend=self._backend_id)

        # Build repo profile section from available profiles
        repo_profile_section = self._build_repo_profile_section()

        # Collect test/lint/build commands from profiles (use first non-null)
        test_cmd = "npm test or pytest (auto-detect)"
        lint_cmd = "npm run lint or ruff check (auto-detect)"
        build_cmd = "npm run build (if applicable)"

        for profile in self._repo_profiles.values():
            if profile.get("test_command") and test_cmd.startswith("npm test"):
                test_cmd = profile["test_command"]
            if profile.get("lint_command") and lint_cmd.startswith("npm run lint"):
                lint_cmd = profile["lint_command"]
            if profile.get("build_command") and build_cmd.startswith("npm run build"):
                build_cmd = profile["build_command"]

        browser_tools_section = _BROWSER_TOOLS_SECTION if self._mcp_config_path else ""

        # Build environment profile section for instruction file
        environment_profile_section = ""
        if self._tenant_env_profiles:
            from src.services.environment_profiles import render_environment_profiles_section
            environment_profile_section = "\n" + render_environment_profiles_section(self._tenant_env_profiles)

        content = _INSTRUCTION_FILE_TEMPLATE.format(
            test_command=test_cmd,
            lint_command=lint_cmd,
            build_command=build_cmd,
            browser_tools_section=browser_tools_section,
            repo_profile_section=repo_profile_section,
            environment_profile_section=environment_profile_section,
        )

        # Write for the appropriate backend
        if self._backend_id in ("claude", "claude_code"):
            await self._env.write_file("CLAUDE.md", content)
            log.debug("Wrote CLAUDE.md instruction file")
        elif self._backend_id == "codex":
            await self._env.write_file("AGENTS.md", content)
            log.debug("Wrote AGENTS.md instruction file")
        elif self._backend_id == "opencode":
            # OpenCode natively supports AGENTS.md
            await self._env.write_file("AGENTS.md", content)
            log.debug("Wrote AGENTS.md instruction file (for OpenCode)")
        # mock backend doesn't need instruction files

        # Write MCP config for backends that use a config file approach
        if self._mcp_config_path and self._backend_id == "codex":
            await self._write_codex_mcp_config()
        # OpenCode always needs config (permission: allow prevents non-TTY hang)
        if self._backend_id == "opencode":
            await self._write_opencode_config()

    async def _write_codex_mcp_config(self) -> None:
        """Write .codex/config.toml with MCP server entries for Codex."""
        content = (
            '[mcp_servers.playwright]\n'
            'command = "npx"\n'
            'args = ["-y", "@playwright/mcp", "--headless"]\n'
        )
        await self._env.run_command("mkdir -p .codex")
        await self._env.write_file(".codex/config.toml", content)

    async def _write_opencode_config(self) -> None:
        """Write .opencode/config.json with permission config.

        Setting permission to "allow" prevents OpenCode from prompting for
        tool approvals, which hangs in non-TTY environments (SSH, Docker).

        Note: MCP servers are NOT included because OpenCode may hang trying
        to start them (e.g. npx playwright requires network + chromium).
        """
        config: dict = {
            "permission": "allow",
        }

        content = json.dumps(config, indent=2)
        await self._env.run_command("mkdir -p .opencode")
        await self._env.write_file(".opencode/config.json", content)
        logger.debug("Wrote .opencode/config.json", component="mcp_lifecycle")

    def _build_repo_profile_section(self) -> str:
        """Build markdown section with repo profile info."""
        if not self._repo_profiles:
            return ""

        parts = ["\n## Repository Profiles"]
        for repo_name, profile in self._repo_profiles.items():
            parts.append(f"\n### {repo_name}")

            tech_stack = profile.get("tech_stack", [])
            if tech_stack:
                parts.append(f"- **Tech stack:** {', '.join(tech_stack)}")

            if profile.get("test_command"):
                parts.append(f"- **Test command:** `{profile['test_command']}`")
            if profile.get("lint_command"):
                parts.append(f"- **Lint command:** `{profile['lint_command']}`")
            if profile.get("build_command"):
                parts.append(f"- **Build command:** `{profile['build_command']}`")

            key_dirs = profile.get("key_directories", {})
            if key_dirs:
                dir_lines = ", ".join(f"`{k}` ({v})" for k, v in list(key_dirs.items())[:8])
                parts.append(f"- **Key directories:** {dir_lines}")

            entry_points = profile.get("entry_points", [])
            if entry_points:
                parts.append(f"- **Entry points:** {', '.join(f'`{e}`' for e in entry_points[:5])}")

            purpose = profile.get("purpose", "")
            if purpose:
                parts.append(f"- **Purpose:** {purpose}")

        return "\n".join(parts)

    async def _setup_auth(self) -> None:
        """Run any pre-auth setup required by the agent CLI."""
        api_key = self._credentials.get("apiKey", "")
        if not api_key:
            return

        if self._backend_id in ("codex",):
            result = await self._login_codex_with_api_key(api_key)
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
            model = self._credentials.get("model", settings.agent_model)
            max_turns = self._credentials.get("max_turns", settings.agent_max_turns)
            budget = self._credentials.get("budget_usd", settings.agent_budget_usd)
            mcp_flag = f" --mcp-config {self._mcp_config_path}" if self._mcp_config_path else ""
            return (
                f'claude -p "$(cat _prompt.md)" '
                f'--allowedTools "Bash,Read,Write,Edit,Glob,Grep,WebFetch" '
                f'--max-turns {max_turns} '
                f'--max-budget-usd {budget} '
                f'--verbose '
                f'--output-format stream-json '
                f'--model {model}'
                f'{mcp_flag}'
            )

        if self._backend_id == "opencode":
            model_flag = ""
            model = self._credentials.get("model", "")
            provider = self._credentials.get("provider", "")
            if model:
                # OpenCode uses -m provider/model format
                if provider and "/" not in model:
                    model_flag = f" -m {provider}/{model}"
                else:
                    model_flag = f" -m {model}"
            # --title skips title-generation LLM call (hangs in non-TTY)
            # --print-logs sends progress to stderr for streaming
            return f'opencode run "$(cat _prompt.md)" --title "ticket-task" --print-logs{model_flag}'

        if self._backend_id == "mock":
            # Mock agent for E2E testing — reads the prompt, writes a resolved _result.json
            return (
                'echo "Mock agent running..." && '
                'echo \'{"outcome": "resolved", "response": "This is a mock agent response. '
                'The footer copyright year should use new Date().getFullYear() instead of a hardcoded value."}\' '
                '> _result.json && echo "Mock agent done — wrote _result.json"'
            )

        raise ValueError(f"Unknown agent backend: {self._backend_id}")

    def _build_resume_command(self) -> str:
        """Build the resume CLI command for native session resume."""
        sid = self._resume_session_id

        if self._backend_id in ("claude", "claude_code"):
            model = self._credentials.get("model", settings.agent_model)
            max_turns = self._credentials.get("max_turns", settings.agent_max_turns)
            budget = self._credentials.get("budget_usd", settings.agent_budget_usd)
            mcp_flag = f" --mcp-config {self._mcp_config_path}" if self._mcp_config_path else ""
            return (
                f'claude -p --resume {sid} "$(cat _prompt.md)" '
                f'--allowedTools "Bash,Read,Write,Edit,Glob,Grep,WebFetch" '
                f'--max-turns {max_turns} '
                f'--max-budget-usd {budget} '
                f'--verbose '
                f'--output-format stream-json '
                f'--model {model}'
                f'{mcp_flag}'
            )

        if self._backend_id in ("codex",):
            model_flag = ""
            if self._credentials.get("model"):
                model_flag = f" --model {self._credentials['model']}"
            return (
                f'codex exec resume {sid} "$(cat _prompt.md)" '
                f'--dangerously-bypass-approvals-and-sandbox '
                f'--skip-git-repo-check{model_flag}'
            )

        if self._backend_id == "opencode":
            model_flag = ""
            model = self._credentials.get("model", "")
            provider = self._credentials.get("provider", "")
            if model:
                if provider and "/" not in model:
                    model_flag = f" -m {provider}/{model}"
                else:
                    model_flag = f" -m {model}"
            return f'opencode run "$(cat _prompt.md)" --session {sid} --title "ticket-task" --print-logs{model_flag}'

        if self._backend_id == "mock":
            return (
                'echo "Mock agent resuming..." && '
                'echo \'{"outcome": "resolved", "response": "Mock resume response."}\' '
                '> _result.json && echo "Mock agent done"'
            )

        raise ValueError(f"Unknown agent backend: {self._backend_id}")

    def _wrap_with_timeout(self, cmd: str) -> str:
        """Wrap command with an external timeout to kill hung processes.

        Uses the `timeout` command (coreutils) which sends SIGTERM, then
        SIGKILL after a grace period. This is a safety net for agents
        (like OpenCode) that may hang after completing work.
        """
        timeout_secs = self._credentials.get("timeout", settings.agent_timeout_seconds)
        # timeout --signal=TERM --kill-after=10s <seconds> <cmd>
        return f"timeout --signal=TERM --kill-after=10 {timeout_secs} {cmd}"

    async def _write_agent_credentials(self) -> None:
        """Write agent credentials into the workspace.

        For Codex: uses `codex login --with-api-key` (v0.106+ no longer
        reads OPENAI_API_KEY from env).
        For Claude Code OAuth: writes CLAUDE_CODE_OAUTH_TOKEN and unsets
        ANTHROPIC_API_KEY, plus creates onboarding file.
        For others: appends export lines to .env.agent which is sourced
        by all environment backends before running commands.
        """
        api_key = self._credentials.get("apiKey", "")
        auth_method = self._credentials.get("authMethod", "")
        provider = self._credentials.get("provider", "")

        # Codex v0.106+ requires `codex login` — env var is ignored
        if self._backend_id in ("codex",) and api_key:
            await self._login_codex_with_api_key(api_key)
            return

        lines: list[str] = []

        if self._backend_id in ("claude", "claude_code"):
            if auth_method == "oauth":
                access_token = self._credentials.get("accessToken", "")
                if access_token:
                    lines.append(f"export CLAUDE_CODE_OAUTH_TOKEN={access_token}")
                    lines.append("unset ANTHROPIC_API_KEY")
            elif api_key:
                lines.append(f"export ANTHROPIC_API_KEY={api_key}")

        elif self._backend_id == "opencode":
            if provider == "openai" and api_key:
                lines.append(f"export OPENAI_API_KEY={api_key}")
            elif provider == "anthropic" and api_key:
                lines.append(f"export ANTHROPIC_API_KEY={api_key}")
            elif api_key:
                lines.append(f"export OPENCODE_API_KEY={api_key}")

        if not lines:
            return

        await self._write_secret_env(lines)

        # For OAuth: create onboarding file so Claude Code skips interactive setup
        if self._backend_id in ("claude", "claude_code") and auth_method == "oauth":
            await self._env.run_command(
                'mkdir -p ~/.claude && echo \'{"hasCompletedOnboarding": true}\' > ~/.claude.json'
            )

    async def _login_codex_with_api_key(self, api_key: str):
        secret_path = ".ttpr-codex-api-key"
        await self._env.write_file(secret_path, api_key)
        return await self._env.run_command(
            "chmod 600 .ttpr-codex-api-key && "
            "cat .ttpr-codex-api-key | codex login --with-api-key; "
            'status=$?; rm -f .ttpr-codex-api-key; exit "$status"'
        )

    async def _write_secret_env(self, lines: list[str]) -> None:
        secret_path = ".ttpr-agent-secrets.sh"
        source_line = (
            f"test -f {shlex.quote(secret_path)} && source {shlex.quote(secret_path)}"
        )
        await self._env.write_file(secret_path, "\n".join(lines) + "\n")
        await self._env.run_command(f"chmod 600 {shlex.quote(secret_path)}")

        try:
            existing_env = await self._env.read_file(".env.agent")
        except Exception:
            existing_env = ""

        if source_line in existing_env:
            return

        next_env = existing_env.rstrip("\n")
        if next_env:
            next_env += "\n"
        next_env += source_line + "\n"
        await self._env.write_file(".env.agent", next_env)

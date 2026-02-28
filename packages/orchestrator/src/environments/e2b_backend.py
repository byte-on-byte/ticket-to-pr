from __future__ import annotations

import asyncio
import time
import uuid
from typing import AsyncIterator

from e2b_code_interpreter import Sandbox
from e2b.sandbox.commands.command_handle import CommandExitException

from src.environments.types import (
    CommandResult,
    DevEnvironment,
    EnvironmentCapability,
    EnvironmentConfig,
    EnvironmentInfo,
    StreamChunk,
)
from src.shared.logger import logger


class E2BEnvironment(DevEnvironment):
    """E2B cloud sandbox-based development environment.

    Uses the E2B SDK to create isolated cloud sandboxes.
    """

    def __init__(self) -> None:
        self._sandbox: Sandbox | None = None
        self._work_dir: str = "/home/user/workspace"
        self._environment_id: str = ""
        self._config: dict = {}

    def configure(self, config: dict) -> None:
        """Store config for provision/reconnect."""
        self._config = config

    # --- Lifecycle ---

    async def provision(self, config: EnvironmentConfig) -> EnvironmentInfo:
        self._config = config.config
        template_id = config.config.get("template_id", "base")
        timeout_seconds = config.config.get("timeout_seconds", 1800)

        self._environment_id = f"e2b-{uuid.uuid4().hex[:12]}"

        logger.info(
            "Provisioning E2B environment",
            template=template_id,
            timeout=timeout_seconds,
            environment_id=self._environment_id,
        )

        api_key = config.config.get("api_key", "")
        kwargs: dict = {"timeout": timeout_seconds}
        if template_id != "base":
            kwargs["template"] = template_id
        if api_key:
            kwargs["api_key"] = api_key

        self._sandbox = Sandbox.create(**kwargs)

        # Create workspace dir
        self._sandbox.commands.run(f"mkdir -p {self._work_dir}")

        logger.info(
            "E2B environment provisioned",
            environment_id=self._environment_id,
            sandbox_id=self._sandbox.sandbox_id,
        )

        return EnvironmentInfo(
            environment_id=self._environment_id,
            working_dir=self._work_dir,
            capabilities=EnvironmentCapability(),
            metadata={
                "backend": "e2b",
                "template": template_id,
                "sandbox_id": self._sandbox.sandbox_id if self._sandbox else "",
            },
        )

    async def reconnect(self, environment_id: str) -> None:
        """Reconnect to an existing E2B sandbox via sandbox_id in config/metadata."""
        sandbox_id = self._config.get("sandbox_id", "")
        api_key = self._config.get("api_key", "")

        if not sandbox_id:
            raise RuntimeError(
                "E2B reconnect requires sandbox_id in config/metadata. "
                "Ensure environmentMetadata is merged into config."
            )

        connect_kwargs: dict = {"sandbox_id": sandbox_id}
        if api_key:
            connect_kwargs["api_key"] = api_key

        self._sandbox = Sandbox.connect(**connect_kwargs)
        self._environment_id = environment_id

        # Verify sandbox is alive
        try:
            self._sandbox.commands.run("echo ok", timeout=10)
        except Exception as e:
            raise RuntimeError(f"E2B sandbox not reachable after reconnect: {e}")

        logger.info(
            "Reconnected to E2B environment",
            environment_id=environment_id,
            sandbox_id=sandbox_id,
        )

    async def cleanup(self) -> None:
        if self._sandbox:
            try:
                self._sandbox.kill()
                logger.debug("E2B environment cleaned up", environment_id=self._environment_id)
            except Exception as e:
                logger.warning(
                    "Failed to clean up E2B environment",
                    error=str(e),
                    environment_id=self._environment_id,
                )
            finally:
                self._sandbox = None

    # --- Workspace setup ---

    async def setup_workspace(
        self,
        repos: list[tuple[str, str]],
        git_user_name: str = "ticket-to-pr[bot]",
        git_user_email: str = "ticket-to-pr[bot]@users.noreply.github.com",
        git_token: str = "",
        env_vars: dict[str, str] | None = None,
    ) -> None:
        if not self._sandbox:
            raise RuntimeError("E2B sandbox not provisioned")

        logger.info(
            "Setting up E2B workspace",
            environment_id=self._environment_id,
            repo_count=len(repos),
        )

        # Configure git
        self._exec(f'git config --global user.name "{git_user_name}"')
        self._exec(f'git config --global user.email "{git_user_email}"')

        if git_token:
            self._exec(
                f"git config --global credential.helper "
                f"'!f() {{ echo \"protocol=https\"; echo \"host=github.com\"; "
                f"echo \"username=x-access-token\"; echo \"password={git_token}\"; }}; f'"
            )
            self._exec(
                f"echo '{git_token}' | gh auth login --with-token 2>/dev/null || true"
            )

            # Write .env.agent for agent tools (include user-local bin for CLI installs)
            env_lines = [
                'export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"',
                f"export GITHUB_TOKEN={git_token}",
            ]
            if env_vars:
                for k, v in env_vars.items():
                    env_lines.append(f"export {k}={v}")
            self._sandbox.files.write(
                f"{self._work_dir}/.env.agent",
                "\n".join(env_lines) + "\n",
            )

        # Clone repos
        for repo_url, branch in repos:
            repo_path = repo_url.rstrip("/").removesuffix(".git")
            parts = repo_path.split("/")
            subdir_name = f"{parts[-2]}--{parts[-1]}"
            clone_target = f"{self._work_dir}/{subdir_name}"

            result = self._exec(
                f"git clone --depth 1 --branch {branch} {repo_url} {clone_target}"
            )
            if result.exit_code != 0:
                raise RuntimeError(f"Failed to clone {repo_url}: {result.stderr}")

            if git_token:
                self._exec(
                    f"cd {clone_target} && git fetch --unshallow 2>/dev/null || true"
                )

            logger.info("Repo cloned into E2B workspace", subdir=subdir_name)

    # --- Execution ---

    async def run_command(self, cmd: str, timeout: int = 300) -> CommandResult:
        if not self._sandbox:
            raise RuntimeError("E2B sandbox not provisioned")

        # Source env file if it exists
        env_file = f"{self._work_dir}/.env.agent"
        full_cmd = f"test -f {env_file} && source {env_file}; cd {self._work_dir} && {cmd}"

        try:
            result = self._sandbox.commands.run(full_cmd, timeout=timeout)
            return CommandResult(
                stdout=result.stdout or "",
                stderr=result.stderr or "",
                exit_code=result.exit_code,
            )
        except CommandExitException as e:
            return CommandResult(
                stdout=e.stdout or "",
                stderr=e.stderr or "",
                exit_code=e.exit_code,
            )

    async def run_command_streaming(
        self, cmd: str, timeout: int = 1800
    ) -> AsyncIterator[StreamChunk]:
        if not self._sandbox:
            raise RuntimeError("E2B sandbox not provisioned")

        env_file = f"{self._work_dir}/.env.agent"
        full_cmd = f"test -f {env_file} && source {env_file}; cd {self._work_dir} && {cmd}"

        loop = asyncio.get_event_loop()
        queue: asyncio.Queue = asyncio.Queue()
        _DONE = object()

        def _on_stdout(data) -> None:
            text = data.line if hasattr(data, "line") else str(data)
            loop.call_soon_threadsafe(
                queue.put_nowait,
                StreamChunk(text=text + "\n", stream="stdout", timestamp=time.time()),
            )

        def _on_stderr(data) -> None:
            text = data.line if hasattr(data, "line") else str(data)
            loop.call_soon_threadsafe(
                queue.put_nowait,
                StreamChunk(text=text + "\n", stream="stderr", timestamp=time.time()),
            )

        def _run_blocking() -> None:
            try:
                self._sandbox.commands.run(
                    full_cmd,
                    timeout=timeout,
                    on_stdout=_on_stdout,
                    on_stderr=_on_stderr,
                )
            except CommandExitException:
                pass  # Output already streamed via callbacks
            finally:
                loop.call_soon_threadsafe(queue.put_nowait, _DONE)

        # Run the blocking E2B call in a thread
        fut = loop.run_in_executor(None, _run_blocking)

        # Yield chunks as they arrive
        while True:
            item = await queue.get()
            if item is _DONE:
                break
            yield item

        # Ensure the executor thread is done
        await fut

    # --- File operations ---

    async def read_file(self, path: str) -> str:
        if not self._sandbox:
            raise RuntimeError("E2B sandbox not provisioned")
        try:
            content = self._sandbox.files.read(f"{self._work_dir}/{path}")
            return content
        except Exception as e:
            if "not found" in str(e).lower() or "no such file" in str(e).lower():
                raise FileNotFoundError(f"File not found: {path}")
            raise

    async def write_file(self, path: str, content: str) -> None:
        if not self._sandbox:
            raise RuntimeError("E2B sandbox not provisioned")
        # Ensure parent directory exists
        full_path = f"{self._work_dir}/{path}"
        parent = "/".join(full_path.rsplit("/")[:-1])
        if parent:
            self._exec(f"mkdir -p {parent}")
        self._sandbox.files.write(full_path, content)

    # --- Health ---

    async def heartbeat(self) -> bool:
        if not self._sandbox:
            return False
        try:
            result = self._sandbox.commands.run("echo ok", timeout=10)
            return result.exit_code == 0
        except Exception:
            return False

    @property
    def working_dir(self) -> str:
        return self._work_dir

    # --- Internal ---

    def _exec(self, cmd: str) -> CommandResult:
        """Run a command in the sandbox (sync helper)."""
        try:
            result = self._sandbox.commands.run(cmd)
            return CommandResult(
                stdout=result.stdout or "",
                stderr=result.stderr or "",
                exit_code=result.exit_code,
            )
        except CommandExitException as e:
            return CommandResult(
                stdout=e.stdout or "",
                stderr=e.stderr or "",
                exit_code=e.exit_code,
            )

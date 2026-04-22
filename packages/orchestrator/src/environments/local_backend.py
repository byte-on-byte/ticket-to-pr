from __future__ import annotations

import asyncio
import os
import shlex
import shutil
import tempfile
import time
from typing import AsyncIterator

from src.environments.types import (
    CommandResult,
    DevEnvironment,
    EnvironmentCapability,
    EnvironmentConfig,
    EnvironmentInfo,
    StreamChunk,
)
from src.shared.logger import logger


class LocalEnvironment(DevEnvironment):
    """Local subprocess-based development environment.

    Runs commands directly on the host machine in a temp directory.
    Suitable for development and single-machine deployments.
    """

    def __init__(self) -> None:
        self._work_dir: str = ""
        self._environment_id: str = ""

    # --- Lifecycle ---

    async def provision(self, config: EnvironmentConfig) -> EnvironmentInfo:
        self._work_dir = tempfile.mkdtemp(prefix="ticket-to-pr-env-")
        self._environment_id = os.path.basename(self._work_dir)
        logger.info(
            "Provisioned local environment",
            environment_id=self._environment_id,
            work_dir=self._work_dir,
        )
        return EnvironmentInfo(
            environment_id=self._environment_id,
            working_dir=self._work_dir,
            capabilities=EnvironmentCapability(),
            metadata={"backend": "local"},
        )

    async def reconnect(self, environment_id: str) -> None:
        # For local environments, the work_dir IS the environment_id's parent
        # We need to find the temp dir that matches
        tmp_base = tempfile.gettempdir()
        candidate = os.path.join(tmp_base, environment_id)
        if os.path.isdir(candidate):
            self._work_dir = candidate
            self._environment_id = environment_id
            logger.info("Reconnected to local environment", environment_id=environment_id)
        else:
            raise RuntimeError(f"Local environment not found: {environment_id}")

    async def cleanup(self) -> None:
        if self._work_dir and os.path.exists(self._work_dir):
            try:
                shutil.rmtree(self._work_dir)
                logger.debug("Local environment cleaned up", work_dir=self._work_dir)
            except Exception as e:
                logger.warning(
                    "Failed to clean up local environment",
                    error=str(e),
                    work_dir=self._work_dir,
                )

    # --- Workspace setup ---

    async def setup_workspace(
        self,
        repos: list[tuple[str, str]],
        git_user_name: str = "ticket-to-pr[bot]",
        git_user_email: str = "ticket-to-pr[bot]@users.noreply.github.com",
        git_token: str = "",
        env_vars: dict[str, str] | None = None,
    ) -> None:
        logger.info(
            "Setting up local workspace",
            work_dir=self._work_dir,
            repo_count=len(repos),
        )

        # Configure git identity scoped to this workspace
        await self.run_command(f'git config --global user.name "{git_user_name}"')
        await self.run_command(f'git config --global user.email "{git_user_email}"')

        secret_env_path = os.path.join(self._work_dir, ".ttpr-secrets.sh")

        if git_token or env_vars:
            with open(secret_env_path, "w") as f:
                lines: list[str] = []
                if git_token:
                    lines.append(f"export GITHUB_TOKEN={shlex.quote(git_token)}")
                    lines.append(f"export GH_TOKEN={shlex.quote(git_token)}")
                if env_vars:
                    for key, value in env_vars.items():
                        lines.append(f"export {key}={shlex.quote(str(value))}")
                f.write("\n".join(lines) + "\n")
            os.chmod(secret_env_path, 0o600)

        # Set up credential helper if token provided
        if git_token:
            credential_script = os.path.join(self._work_dir, ".git-credential-helper.sh")
            with open(credential_script, "w") as f:
                f.write(
                    "#!/usr/bin/env bash\n"
                    "set -euo pipefail\n"
                    f"test -f {shlex.quote(secret_env_path)} && source {shlex.quote(secret_env_path)}\n"
                    'token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"\n'
                    'if [ -z "$token" ]; then\n'
                    '  echo "Missing GitHub token for credential helper" >&2\n'
                    "  exit 1\n"
                    "fi\n"
                    'echo "protocol=https"\n'
                    'echo "host=github.com"\n'
                    'echo "username=x-access-token"\n'
                    'echo "password=$token"\n'
                )
            os.chmod(credential_script, 0o700)
            await self.run_command(f"git config --global credential.helper '{credential_script}'")

        # Write agent environment so git identity and auth survive HOME remapping.
        env_path = os.path.join(self._work_dir, ".env.agent")
        home = os.path.expanduser("~")
        extra_paths = [
            os.path.join(home, ".opencode", "bin"),
            os.path.join(home, ".local", "bin"),
            "/usr/local/bin",
            "/opt/homebrew/bin",
        ]
        # Include fnm node bin directories (covers opencode, codex, npx etc.)
        import glob
        for fnm_dir in [
            os.path.join(home, "Library", "Application Support", "fnm-arm64"),
            os.path.join(home, "Library", "Application Support", "fnm"),
        ]:
            for node_bin in glob.glob(os.path.join(fnm_dir, "node-versions", "*", "installation", "bin")):
                if os.path.isdir(node_bin):
                    extra_paths.append(node_bin)
                    break  # Use first (latest) version found per fnm dir
        path_ext = ":".join(p for p in extra_paths if os.path.isdir(p))
        env_lines: list[str] = []
        if path_ext:
            env_lines.append(f'export PATH="{path_ext}:$PATH"')
        env_lines.extend([
            f"export GIT_CONFIG_GLOBAL={shlex.quote(os.path.join(home, '.gitconfig'))}",
            f"export GIT_AUTHOR_NAME={shlex.quote(git_user_name)}",
            f"export GIT_AUTHOR_EMAIL={shlex.quote(git_user_email)}",
            f"export GIT_COMMITTER_NAME={shlex.quote(git_user_name)}",
            f"export GIT_COMMITTER_EMAIL={shlex.quote(git_user_email)}",
        ])
        if git_token or env_vars:
            env_lines.append(f"test -f {shlex.quote(secret_env_path)} && source {shlex.quote(secret_env_path)}")
        with open(env_path, "w") as f:
            f.write("\n".join(env_lines) + "\n")

        # Clone repos into subdirectories
        for repo_url, branch in repos:
            repo_path = repo_url.rstrip("/").removesuffix(".git")
            parts = repo_path.split("/")
            subdir_name = f"{parts[-2]}--{parts[-1]}"
            clone_target = os.path.join(self._work_dir, subdir_name)

            proc = await asyncio.create_subprocess_exec(
                "git", "clone", "--depth", "1", "--branch", branch,
                repo_url, clone_target,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await proc.communicate()

            if proc.returncode != 0:
                raise RuntimeError(
                    f"Failed to clone {repo_url}: {stderr.decode('utf-8', errors='replace')}"
                )

            # Unshallow and set push remote if token is present
            if git_token:
                await self.run_command(
                    f"cd {clone_target} && git fetch --unshallow 2>/dev/null || true"
                )

            logger.info("Repo cloned into workspace", subdir=subdir_name)

    # --- Execution ---

    async def run_command(self, cmd: str, timeout: int = 300) -> CommandResult:
        # Source env file if it exists (use '.' for POSIX sh compatibility)
        env_file = os.path.join(self._work_dir, ".env.agent")
        if os.path.exists(env_file):
            cmd = f". {env_file} && {cmd}"

        proc = await asyncio.create_subprocess_shell(
            cmd,
            cwd=self._work_dir,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.communicate()
            return CommandResult(stdout="", stderr="Command timed out", exit_code=124)

        return CommandResult(
            stdout=stdout.decode("utf-8", errors="replace"),
            stderr=stderr.decode("utf-8", errors="replace"),
            exit_code=proc.returncode or 0,
        )

    async def run_command_streaming(
        self, cmd: str, timeout: int = 1800
    ) -> AsyncIterator[StreamChunk]:
        env_file = os.path.join(self._work_dir, ".env.agent")
        if os.path.exists(env_file):
            cmd = f". {env_file} && {cmd}"

        proc = await asyncio.create_subprocess_shell(
            cmd,
            cwd=self._work_dir,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        _SENTINEL = object()
        queue: asyncio.Queue = asyncio.Queue()

        async def _reader(stream: asyncio.StreamReader | None, name: str) -> None:
            if not stream:
                await queue.put(_SENTINEL)
                return
            try:
                while True:
                    data = await stream.read(4096)
                    if not data:
                        break
                    await queue.put(
                        StreamChunk(
                            text=data.decode("utf-8", errors="replace"),
                            stream=name,
                            timestamp=time.time(),
                        )
                    )
            finally:
                await queue.put(_SENTINEL)

        # Launch concurrent readers for stdout and stderr
        asyncio.create_task(_reader(proc.stdout, "stdout"))
        asyncio.create_task(_reader(proc.stderr, "stderr"))

        # Yield interleaved chunks until both streams are done
        done_count = 0
        while done_count < 2:
            item = await queue.get()
            if item is _SENTINEL:
                done_count += 1
            else:
                yield item

        await proc.wait()

    # --- File operations ---

    async def read_file(self, path: str) -> str:
        full_path = os.path.join(self._work_dir, path)
        with open(full_path, "r") as f:
            return f.read()

    async def write_file(self, path: str, content: str | bytes) -> None:
        full_path = os.path.join(self._work_dir, path)
        os.makedirs(os.path.dirname(full_path), exist_ok=True)
        if isinstance(content, bytes):
            with open(full_path, "wb") as f:
                f.write(content)
            return
        with open(full_path, "w") as f:
            f.write(content)

    # --- Health ---

    async def heartbeat(self) -> bool:
        return os.path.isdir(self._work_dir)

    @property
    def working_dir(self) -> str:
        return self._work_dir

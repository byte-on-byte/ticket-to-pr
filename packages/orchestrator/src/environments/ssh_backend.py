from __future__ import annotations

import asyncio
import posixpath
import shlex
import time
import uuid
from typing import AsyncIterator

import asyncssh

from src.environments.types import (
    CommandResult,
    DevEnvironment,
    EnvironmentCapability,
    EnvironmentConfig,
    EnvironmentInfo,
    StreamChunk,
)
from src.shared.logger import logger


class SSHEnvironment(DevEnvironment):
    """SSH-based development environment.

    Connects to an existing remote machine (EC2, etc.) via SSH and
    creates an isolated workspace directory. The remote machine's
    existing tools (Jenkins, K8s, DBs) are naturally available.
    """

    def __init__(self) -> None:
        self._conn: asyncssh.SSHClientConnection | None = None
        self._work_dir: str = ""
        self._environment_id: str = ""
        self._host: str = ""
        self._port: int = 22
        self._username: str = ""
        self._key_data: str = ""
        self._key_path: str = ""
        self._workspace_base: str = ""
        self._known_hosts_path: str = ""
        self._allow_insecure_host_key: bool = False

    def configure(self, config: dict) -> None:
        """Store connection config for provision/reconnect."""
        self._host = config.get("host", "")
        self._port = config.get("port", 22)
        self._username = config.get("username", "ubuntu")
        self._key_data = config.get("private_key", "")
        self._key_path = config.get("private_key_path", "")
        self._known_hosts_path = config.get("known_hosts_path", "")
        self._allow_insecure_host_key = bool(config.get("allow_insecure_host_key", False))
        self._workspace_base = config.get(
            "workspace_base",
            f"/home/{self._username}/ticket-to-pr-workspaces",
        )

    def _secret_env_path(self) -> str:
        return f"{self._work_dir}/.ttpr-secrets.sh"

    def _credential_helper_path(self) -> str:
        return f"{self._work_dir}/.git-credential-helper.sh"

    def _render_secret_exports(
        self,
        *,
        git_token: str = "",
        env_vars: dict[str, str] | None = None,
    ) -> str:
        lines: list[str] = []
        if git_token:
            lines.append(f"export GITHUB_TOKEN={shlex.quote(git_token)}")
            lines.append(f"export GH_TOKEN={shlex.quote(git_token)}")
        if env_vars:
            lines.extend(
                f"export {key}={shlex.quote(str(value))}"
                for key, value in env_vars.items()
            )
        return "\n".join(lines) + ("\n" if lines else "")

    # --- Lifecycle ---

    async def provision(self, config: EnvironmentConfig) -> EnvironmentInfo:
        self.configure(config.config)

        session_id = uuid.uuid4().hex[:12]
        self._environment_id = f"ssh-{session_id}"
        self._work_dir = f"{self._workspace_base}/{session_id}"

        logger.info(
            "Provisioning SSH environment",
            host=self._host,
            port=self._port,
            environment_id=self._environment_id,
        )

        # Connect
        self._conn = await self._ssh_connect()

        # Create workspace directory
        result = await self._conn.run(f"mkdir -p {self._work_dir}", check=True)

        # Detect capabilities from available tools
        capabilities = EnvironmentCapability()
        cap_checks = {
            "has_database_clients": "which psql mysql redis-cli 2>/dev/null",
            "has_kubernetes": "which kubectl 2>/dev/null",
            "has_browser": "which chromium google-chrome playwright 2>/dev/null",
        }
        for cap_name, check_cmd in cap_checks.items():
            result = await self._conn.run(check_cmd)
            if result.returncode == 0:
                setattr(capabilities, cap_name, True)

        logger.info("SSH environment provisioned", environment_id=self._environment_id)

        return EnvironmentInfo(
            environment_id=self._environment_id,
            working_dir=self._work_dir,
            capabilities=capabilities,
            metadata={
                "backend": "ssh",
                "host": self._host,
                "port": self._port,
                "username": self._username,
                "workspace_base": self._workspace_base,
            },
        )

    async def reconnect(self, environment_id: str) -> None:
        """Reconnect to an existing SSH environment.

        Requires configure() to have been called first (via factory).
        """
        if not self._host:
            raise RuntimeError(
                "SSH reconnect requires connection config. "
                "Call configure() or use get_environment() factory first."
            )

        self._conn = await self._ssh_connect()
        self._environment_id = environment_id

        # Reconstruct work_dir from environment_id (format: "ssh-{session_id}")
        session_id = environment_id.removeprefix("ssh-")
        self._work_dir = f"{self._workspace_base}/{session_id}"

        # Verify workspace still exists
        result = await self._conn.run(f"test -d {self._work_dir}")
        if result.returncode != 0:
            raise RuntimeError(f"SSH workspace not found: {self._work_dir}")

        logger.info("Reconnected to SSH environment", environment_id=environment_id)

    async def cleanup(self) -> None:
        if self._conn:
            try:
                # Remove workspace directory and credential files
                await self._conn.run(f"rm -rf {self._work_dir}")
                logger.debug("SSH workspace cleaned up", work_dir=self._work_dir)
            except Exception as e:
                logger.warning(
                    "Failed to clean up SSH workspace",
                    error=str(e),
                    work_dir=self._work_dir,
                )
            finally:
                self._conn.close()
                self._conn = None

    # --- Workspace setup ---

    async def setup_workspace(
        self,
        repos: list[tuple[str, str]],
        git_user_name: str = "ticket-to-pr[bot]",
        git_user_email: str = "ticket-to-pr[bot]@users.noreply.github.com",
        git_token: str = "",
        env_vars: dict[str, str] | None = None,
    ) -> None:
        if not self._conn:
            raise RuntimeError("SSH not connected")

        logger.info(
            "Setting up SSH workspace",
            work_dir=self._work_dir,
            repo_count=len(repos),
        )

        # Configure git identity
        await self._run(f'git config --global user.name "{git_user_name}"')
        await self._run(f'git config --global user.email "{git_user_email}"')

        secret_env_file = self._secret_env_path()
        if git_token or env_vars:
            await self._write_remote_file(
                secret_env_file,
                self._render_secret_exports(
                    git_token=git_token,
                    env_vars=env_vars,
                ),
                mode=0o600,
            )

        # Set up credential helper
        if git_token:
            cred_script = self._credential_helper_path()
            helper_script = "\n".join([
                "#!/usr/bin/env bash",
                "set -euo pipefail",
                f"if [ -f {shlex.quote(secret_env_file)} ]; then",
                f"  source {shlex.quote(secret_env_file)}",
                "fi",
                'token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"',
                'if [ -z "$token" ]; then',
                '  echo "Missing GitHub token for credential helper" >&2',
                "  exit 1",
                "fi",
                'echo "protocol=https"',
                'echo "host=github.com"',
                'echo "username=x-access-token"',
                'echo "password=$token"',
                "",
            ])
            await self._write_remote_file(
                cred_script,
                helper_script,
                mode=0o700,
            )
            await self._run(f"git config --global credential.helper '{cred_script}'")

        # Set env vars so git identity and auth survive HOME remapping during agent runs.
        home_result = await self._run('printf %s "$HOME"')
        home_dir = home_result.stdout.strip() or f"/home/{self._username}"
        env_file = f"{self._work_dir}/.env.agent"
        env_lines = [
            f"export GIT_CONFIG_GLOBAL={shlex.quote(f'{home_dir}/.gitconfig')}",
            f"export GIT_AUTHOR_NAME={shlex.quote(git_user_name)}",
            f"export GIT_AUTHOR_EMAIL={shlex.quote(git_user_email)}",
            f"export GIT_COMMITTER_NAME={shlex.quote(git_user_name)}",
            f"export GIT_COMMITTER_EMAIL={shlex.quote(git_user_email)}",
        ]
        if git_token or env_vars:
            env_lines.append(
                f'test -f {shlex.quote(secret_env_file)} && source {shlex.quote(secret_env_file)}'
            )
        await self._write_remote_file(env_file, "\n".join(env_lines) + "\n", mode=0o600)

        # Clone repos
        for repo_url, branch in repos:
            repo_path = repo_url.rstrip("/").removesuffix(".git")
            parts = repo_path.split("/")
            subdir_name = f"{parts[-2]}--{parts[-1]}"
            clone_target = f"{self._work_dir}/{subdir_name}"

            result = await self._run(
                f"git clone --depth 1 --branch {branch} {repo_url} {clone_target}"
            )
            if result.exit_code != 0:
                raise RuntimeError(f"Failed to clone {repo_url}: {result.stderr}")

            if git_token:
                await self._run(f"cd {clone_target} && git fetch --unshallow 2>/dev/null || true")

            logger.info("Repo cloned into SSH workspace", subdir=subdir_name)

    # --- Execution ---

    async def run_command(self, cmd: str, timeout: int = 300) -> CommandResult:
        return await self._run(cmd, timeout=timeout)

    async def run_command_streaming(
        self, cmd: str, timeout: int = 1800
    ) -> AsyncIterator[StreamChunk]:
        if not self._conn:
            raise RuntimeError("SSH not connected")

        # Source .env.agent if it exists (matches non-streaming _run path)
        env_file = f"{self._work_dir}/.env.agent"
        full_cmd = f"test -f {env_file} && source {env_file}; cd {self._work_dir} && {cmd}"

        process = await self._conn.create_process(
            full_cmd,
            stderr=asyncssh.PIPE,
        )

        _SENTINEL = object()
        queue: asyncio.Queue = asyncio.Queue()

        async def _reader(stream, name: str) -> None:
            try:
                while True:
                    data = await stream.read(4096)
                    if not data:
                        break
                    await queue.put(
                        StreamChunk(
                            text=data,
                            stream=name,
                            timestamp=time.time(),
                        )
                    )
            except asyncssh.BreakReceived:
                pass
            finally:
                await queue.put(_SENTINEL)

        asyncio.create_task(_reader(process.stdout, "stdout"))
        asyncio.create_task(_reader(process.stderr, "stderr"))

        done_count = 0
        while done_count < 2:
            item = await queue.get()
            if item is _SENTINEL:
                done_count += 1
            else:
                yield item

        await process.wait()

    # --- File operations ---

    async def read_file(self, path: str) -> str:
        result = await self._run(f"cat {self._work_dir}/{path}")
        if result.exit_code != 0:
            raise FileNotFoundError(f"File not found: {path}")
        return result.stdout

    async def write_file(self, path: str, content: str | bytes) -> None:
        full_path = f"{self._work_dir}/{path}"
        await self._write_remote_file(full_path, content)

    # --- Health ---

    async def heartbeat(self) -> bool:
        if not self._conn:
            return False
        try:
            result = await self._conn.run("echo ok", timeout=10)
            return result.returncode == 0
        except Exception:
            return False

    @property
    def working_dir(self) -> str:
        return self._work_dir

    # --- Internal ---

    async def _ssh_connect(self) -> asyncssh.SSHClientConnection:
        """Open an SSH connection using the best available auth method."""
        connect_kwargs: dict = {
            "host": self._host,
            "port": self._port,
            "username": self._username,
        }

        if self._allow_insecure_host_key:
            connect_kwargs["known_hosts"] = None
        elif self._known_hosts_path:
            connect_kwargs["known_hosts"] = self._known_hosts_path

        if self._key_data:
            # Raw key content provided (e.g. from encrypted DB credential)
            connect_kwargs["client_keys"] = [asyncssh.import_private_key(self._key_data)]
        elif self._key_path:
            # Key file path provided
            connect_kwargs["client_keys"] = [self._key_path]
        # else: let asyncssh auto-discover keys from ~/.ssh/

        return await asyncssh.connect(**connect_kwargs)

    async def _run(self, cmd: str, timeout: int = 300) -> CommandResult:
        if not self._conn:
            raise RuntimeError("SSH not connected")

        try:
            env_file = f"{self._work_dir}/.env.agent"
            full_cmd = f"test -f {env_file} && source {env_file}; cd {self._work_dir} && {cmd}"
            result = await self._conn.run(
                full_cmd,
                timeout=timeout,
            )
            return CommandResult(
                stdout=result.stdout or "",
                stderr=result.stderr or "",
                exit_code=result.returncode or 0,
            )
        except asyncssh.TimeoutError:
            return CommandResult(stdout="", stderr="Command timed out", exit_code=124)

    async def _write_remote_file(
        self,
        path: str,
        content: str | bytes,
        *,
        mode: int | None = None,
    ) -> None:
        if not self._conn:
            raise RuntimeError("SSH not connected")

        sftp = await self._conn.start_sftp_client()
        try:
            parent_dir = posixpath.dirname(path)
            if parent_dir:
                await sftp.makedirs(parent_dir, exist_ok=True)

            file_mode = "wb" if isinstance(content, bytes) else "w"
            async with sftp.open(path, file_mode) as remote_file:
                await remote_file.write(content)

            if mode is not None:
                await sftp.chmod(path, mode)
        finally:
            sftp.exit()
            sftp.wait_closed()

from __future__ import annotations

import shlex
import time
import uuid
from typing import AsyncIterator

import aiodocker

from src.environments.types import (
    CommandResult,
    DevEnvironment,
    EnvironmentCapability,
    EnvironmentConfig,
    EnvironmentInfo,
    StreamChunk,
)
from src.shared.logger import logger


class DockerEnvironment(DevEnvironment):
    """Docker container-based development environment.

    Creates a long-lived container from a configurable base image,
    runs commands via docker exec, and cleans up on completion.
    """

    def __init__(self) -> None:
        self._docker: aiodocker.Docker | None = None
        self._container: aiodocker.docker.DockerContainer | None = None
        self._container_id: str = ""
        self._work_dir: str = "/workspace"

    # --- Lifecycle ---

    async def provision(self, config: EnvironmentConfig) -> EnvironmentInfo:
        self._docker = aiodocker.Docker()

        image = config.config.get("image", "ghcr.io/ticket-to-pr/agent-base:latest")
        memory_mb = config.config.get("memory_mb", 4096)
        env_id = f"ttp-{uuid.uuid4().hex[:12]}"

        logger.info(
            "Provisioning Docker environment",
            image=image,
            memory_mb=memory_mb,
            environment_id=env_id,
        )

        container_config = {
            "Image": image,
            "Cmd": ["sleep", "infinity"],
            "WorkingDir": self._work_dir,
            "HostConfig": {
                "Memory": memory_mb * 1024 * 1024,
            },
            "Labels": {
                "ticket-to-pr": "true",
                "environment-id": env_id,
            },
        }

        self._container = await self._docker.containers.create_or_replace(
            name=env_id, config=container_config
        )
        await self._container.start()
        self._container_id = env_id

        # Check if devcontainer.json exists and apply postCreateCommand
        capabilities = EnvironmentCapability()
        metadata: dict = {"backend": "docker", "image": image, "container_id": env_id}

        # Read capabilities from config
        cap_config = config.config.get("capabilities", {})
        capabilities.has_browser = cap_config.get("has_browser", False)
        capabilities.has_database_clients = cap_config.get("has_database_clients", False)
        capabilities.has_kubernetes = cap_config.get("has_kubernetes", False)
        capabilities.custom_tools = cap_config.get("custom_tools", [])

        logger.info("Docker environment provisioned", container_id=env_id)

        return EnvironmentInfo(
            environment_id=env_id,
            working_dir=self._work_dir,
            capabilities=capabilities,
            metadata=metadata,
        )

    async def reconnect(self, environment_id: str) -> None:
        self._docker = aiodocker.Docker()
        try:
            self._container = await self._docker.containers.get(environment_id)
            info = await self._container.show()
            if info["State"]["Running"]:
                self._container_id = environment_id
                logger.info("Reconnected to Docker environment", container_id=environment_id)
            else:
                raise RuntimeError(f"Container {environment_id} is not running")
        except aiodocker.exceptions.DockerError as e:
            raise RuntimeError(f"Failed to reconnect to container: {e}")

    async def cleanup(self) -> None:
        if self._container:
            try:
                await self._container.stop()
                await self._container.delete(force=True)
                logger.debug("Docker environment cleaned up", container_id=self._container_id)
            except Exception as e:
                logger.warning(
                    "Failed to clean up Docker environment",
                    error=str(e),
                    container_id=self._container_id,
                )
        if self._docker:
            await self._docker.close()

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
            "Setting up Docker workspace",
            container_id=self._container_id,
            repo_count=len(repos),
        )

        # Configure git identity
        await self._exec(f'git config --global user.name "{git_user_name}"')
        await self._exec(f'git config --global user.email "{git_user_email}"')

        home_result = await self._exec('printf %s "$HOME"')
        home_dir = home_result.stdout.strip() or "/root"
        secret_env_file = f"{self._work_dir}/.ttpr-secrets.sh"
        if git_token or env_vars:
            secret_lines = []
            if git_token:
                secret_lines.append(f"export GITHUB_TOKEN={shlex.quote(git_token)}")
                secret_lines.append(f"export GH_TOKEN={shlex.quote(git_token)}")
            if env_vars:
                for key, value in env_vars.items():
                    secret_lines.append(f"export {key}={shlex.quote(str(value))}")
            secret_content = "\n".join(secret_lines) + "\n"
            import base64
            encoded_secret = base64.b64encode(secret_content.encode()).decode()
            await self._exec(f"echo '{encoded_secret}' | base64 -d > {secret_env_file}")
            await self._exec(f"chmod 600 {secret_env_file}")

        # Set up credential helper for pushing
        if git_token:
            helper_script = "\n".join([
                "#!/usr/bin/env bash",
                "set -euo pipefail",
                f"test -f {shlex.quote(secret_env_file)} && source {shlex.quote(secret_env_file)}",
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
            import base64
            encoded_helper = base64.b64encode(helper_script.encode()).decode()
            helper_path = f"{self._work_dir}/.git-credential-helper.sh"
            await self._exec(f"echo '{encoded_helper}' | base64 -d > {helper_path}")
            await self._exec(f"chmod 700 {helper_path}")
            await self._exec(f"git config --global credential.helper '{helper_path}'")

        # Write .env.agent for agent tools (sourced by run_command)
        env_lines = [
            f'export PATH="{home_dir}/.local/bin:/usr/local/bin:$PATH"',
            f"export GIT_CONFIG_GLOBAL={shlex.quote(f'{home_dir}/.gitconfig')}",
            f"export GIT_AUTHOR_NAME={shlex.quote(git_user_name)}",
            f"export GIT_AUTHOR_EMAIL={shlex.quote(git_user_email)}",
            f"export GIT_COMMITTER_NAME={shlex.quote(git_user_name)}",
            f"export GIT_COMMITTER_EMAIL={shlex.quote(git_user_email)}",
        ]
        if git_token or env_vars:
            env_lines.append(
                f"test -f {shlex.quote(secret_env_file)} && source {shlex.quote(secret_env_file)}"
            )
        env_content = "\n".join(env_lines) + "\n"
        encoded = base64.b64encode(env_content.encode()).decode()
        await self._exec(f"echo '{encoded}' | base64 -d > {self._work_dir}/.env.agent")

        # Clone repos
        for repo_url, branch in repos:
            repo_path = repo_url.rstrip("/").removesuffix(".git")
            parts = repo_path.split("/")
            subdir_name = f"{parts[-2]}--{parts[-1]}"
            clone_target = f"{self._work_dir}/{subdir_name}"

            result = await self._exec(
                f"git clone --depth 1 --branch {branch} {repo_url} {clone_target}"
            )
            if result.exit_code != 0:
                raise RuntimeError(f"Failed to clone {repo_url}: {result.stderr}")

            # Unshallow for proper branching
            if git_token:
                await self._exec(f"cd {clone_target} && git fetch --unshallow 2>/dev/null || true")

            # Check for devcontainer.json
            devcontainer_result = await self._exec(
                f"cat {clone_target}/.devcontainer/devcontainer.json 2>/dev/null"
            )
            if devcontainer_result.exit_code == 0 and devcontainer_result.stdout.strip():
                try:
                    import json
                    devcontainer = json.loads(devcontainer_result.stdout)
                    post_create = devcontainer.get("postCreateCommand")
                    if post_create:
                        logger.info("Running postCreateCommand", repo=subdir_name)
                        await self._exec(f"cd {clone_target} && {post_create}")
                except Exception:
                    pass  # Best-effort devcontainer support

            logger.info("Repo cloned into Docker workspace", subdir=subdir_name)

    # --- Execution ---

    async def run_command(self, cmd: str, timeout: int = 300) -> CommandResult:
        # Source env file if it exists (same pattern as local and E2B backends)
        env_file = f"{self._work_dir}/.env.agent"
        full_cmd = f"test -f {env_file} && source {env_file}; {cmd}"
        return await self._exec(full_cmd, timeout=timeout)

    async def run_command_streaming(
        self, cmd: str, timeout: int = 1800
    ) -> AsyncIterator[StreamChunk]:
        if not self._container:
            raise RuntimeError("Container not provisioned")

        exec_instance = await self._container.exec(
            cmd=["bash", "-c", cmd],
            stdout=True,
            stderr=True,
            workdir=self._work_dir,
        )

        stream = exec_instance.start()
        while True:
            msg = await stream.read_out()
            if msg is None:
                break
            stream_name = "stdout" if msg.stream == 1 else "stderr"
            yield StreamChunk(
                text=msg.data.decode("utf-8", errors="replace"),
                stream=stream_name,
                timestamp=time.time(),
            )

    # --- File operations ---

    async def read_file(self, path: str) -> str:
        result = await self._exec(f"cat {self._work_dir}/{path}")
        if result.exit_code != 0:
            raise FileNotFoundError(f"File not found: {path}")
        return result.stdout

    async def write_file(self, path: str, content: str | bytes) -> None:
        import base64
        raw = content if isinstance(content, bytes) else content.encode()
        encoded = base64.b64encode(raw).decode()
        full_path = f"{self._work_dir}/{path}"
        await self._exec(f"mkdir -p $(dirname {full_path})")
        await self._exec(f"echo '{encoded}' | base64 -d > {full_path}")

    # --- Health ---

    async def heartbeat(self) -> bool:
        if not self._container:
            return False
        try:
            info = await self._container.show()
            return info["State"]["Running"]
        except Exception:
            return False

    @property
    def working_dir(self) -> str:
        return self._work_dir

    # --- Internal ---

    async def _exec(self, cmd: str, timeout: int = 300) -> CommandResult:
        """Run a command inside the container via docker exec."""
        if not self._container:
            raise RuntimeError("Container not provisioned")

        exec_instance = await self._container.exec(
            cmd=["bash", "-c", cmd],
            stdout=True,
            stderr=True,
            workdir=self._work_dir,
        )

        stream = exec_instance.start()
        stdout_parts: list[bytes] = []
        stderr_parts: list[bytes] = []

        while True:
            msg = await stream.read_out()
            if msg is None:
                break
            if msg.stream == 1:  # stdout
                stdout_parts.append(msg.data)
            elif msg.stream == 2:  # stderr
                stderr_parts.append(msg.data)

        inspect = await exec_instance.inspect()
        exit_code = inspect.get("ExitCode", -1)

        stdout_str = b"".join(stdout_parts).decode("utf-8", errors="replace")
        stderr_str = b"".join(stderr_parts).decode("utf-8", errors="replace")

        return CommandResult(
            stdout=stdout_str,
            stderr=stderr_str,
            exit_code=exit_code,
        )

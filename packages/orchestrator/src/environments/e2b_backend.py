from __future__ import annotations

import asyncio
import shlex
import textwrap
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
        self._home_dir: str = "/home/user"
        self._work_dir: str = "/home/user/workspace"
        self._environment_id: str = ""
        self._config: dict = {}

    def configure(self, config: dict) -> None:
        """Store config for provision/reconnect."""
        self._config = config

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
            for key, value in env_vars.items():
                lines.append(f"export {key}={shlex.quote(str(value))}")
        return "\n".join(lines) + ("\n" if lines else "")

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
        self._exec(f"mkdir -p {self._home_dir}/.local/bin")

        secret_env_file = self._secret_env_path()
        if git_token or env_vars:
            self._sandbox.files.write(
                secret_env_file,
                self._render_secret_exports(
                    git_token=git_token,
                    env_vars=env_vars,
                ),
            )
            self._exec(f"chmod 600 {shlex.quote(secret_env_file)}")

        if git_token:
            helper_path = self._credential_helper_path()
            helper_script = textwrap.dedent(
                f"""\
                #!/usr/bin/env bash
                set -euo pipefail

                if [ -f {shlex.quote(secret_env_file)} ]; then
                  source {shlex.quote(secret_env_file)}
                fi

                token="${{GITHUB_TOKEN:-${{GH_TOKEN:-}}}}"
                if [ -z "$token" ]; then
                  echo "Missing GitHub token for credential helper" >&2
                  exit 1
                fi

                echo "protocol=https"
                echo "host=github.com"
                echo "username=x-access-token"
                echo "password=$token"
                """
            )
            self._sandbox.files.write(helper_path, helper_script)
            self._exec(f"chmod 700 {shlex.quote(helper_path)}")
            self._exec(
                f"git config --global credential.helper {shlex.quote(helper_path)}"
            )
            self._install_github_cli_shim()

        # Write .env.agent for agent tools (include absolute paths so HOME remapping is safe)
        env_lines = [
            f'export PATH="{self._home_dir}/.local/bin:/usr/local/bin:$PATH"',
            f"export GIT_CONFIG_GLOBAL={shlex.quote(f'{self._home_dir}/.gitconfig')}",
            f"export GIT_AUTHOR_NAME={shlex.quote(git_user_name)}",
            f"export GIT_AUTHOR_EMAIL={shlex.quote(git_user_email)}",
            f"export GIT_COMMITTER_NAME={shlex.quote(git_user_name)}",
            f"export GIT_COMMITTER_EMAIL={shlex.quote(git_user_email)}",
        ]
        if git_token or env_vars:
            env_lines.append(
                f'test -f {shlex.quote(secret_env_file)} && source {shlex.quote(secret_env_file)}'
            )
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
            if (
                "not found" in str(e).lower()
                or "no such file" in str(e).lower()
                or "does not exist" in str(e).lower()
            ):
                raise FileNotFoundError(f"File not found: {path}")
            raise

    async def write_file(self, path: str, content: str | bytes) -> None:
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

    def _install_github_cli_shim(self) -> None:
        if not self._sandbox:
            raise RuntimeError("E2B sandbox not provisioned")

        shim_paths = [
            f"{self._home_dir}/.local/bin/gh",
            "/usr/local/bin/gh",
        ]
        shim = textwrap.dedent(
            """\
            #!/usr/bin/env bash
            set -euo pipefail

            cmd="${1:-}"
            if [ $# -gt 0 ]; then
              shift
            fi

            token="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
            if [ -z "$token" ]; then
              echo "GH_TOKEN or GITHUB_TOKEN is required" >&2
              exit 1
            fi

            resolve_repo() {
              python3 - <<'PY'
            import re
            import subprocess
            import sys

            origin = subprocess.check_output(
                ["git", "config", "--get", "remote.origin.url"],
                text=True,
            ).strip()
            origin = re.sub(r"^https://x-access-token:[^@]+@github\\.com/", "https://github.com/", origin)
            match = re.search(r"github\\.com[:/]+([^/]+/[^/.]+?)(?:\\.git)?$", origin)
            if not match:
                raise SystemExit("Unable to resolve GitHub repository from remote.origin.url")
            print(match.group(1))
            PY
            }

            github_api() {
              local method="$1"
              local url="$2"
              local payload="${3:-}"
              if [ -n "$payload" ]; then
                curl -fsSL -X "$method" \
                  -H "Authorization: token $token" \
                  -H "Accept: application/vnd.github+json" \
                  "$url" \
                  -d "$payload"
              else
                curl -fsSL -X "$method" \
                  -H "Authorization: token $token" \
                  -H "Accept: application/vnd.github+json" \
                  "$url"
              fi
            }

            if [ "$cmd" = "auth" ] && [ "${1:-}" = "login" ]; then
              cat >/dev/null || true
              exit 0
            fi

            if [ "$cmd" = "pr" ] && [ "${1:-}" = "create" ]; then
              shift
              title=""
              body=""
              draft="false"
              base=""
              head=""
              while [ $# -gt 0 ]; do
                case "$1" in
                  --title)
                    title="${2:-}"
                    shift 2
                    ;;
                  --body)
                    body="${2:-}"
                    shift 2
                    ;;
                  --base)
                    base="${2:-}"
                    shift 2
                    ;;
                  --head)
                    head="${2:-}"
                    shift 2
                    ;;
                  --draft)
                    draft="true"
                    shift
                    ;;
                  *)
                    shift
                    ;;
                esac
              done
              repo="$(resolve_repo)"
              if [ -z "$head" ]; then
                head="$(git rev-parse --abbrev-ref HEAD)"
              fi
              if [ -z "$base" ]; then
                base="$(git remote show origin | awk '/HEAD branch/ {print $NF}' | head -n1)"
              fi
              if [ -z "$base" ]; then
                base="main"
              fi
              payload="$(python3 - "$title" "$head" "$base" "$body" "$draft" <<'PY'
            import json
            import sys

            title, head, base, body, draft = sys.argv[1:]
            print(json.dumps({
                "title": title,
                "head": head,
                "base": base,
                "body": body,
                "draft": draft.lower() == "true",
            }))
            PY
              )"
              github_api POST "https://api.github.com/repos/${repo}/pulls" "$payload"
              exit 0
            fi

            if [ "$cmd" = "pr" ] && [ "${1:-}" = "view" ]; then
              shift
              branch="${1:-}"
              if [ -n "$branch" ]; then
                shift
              fi
              repo="$(resolve_repo)"
              owner="${repo%%/*}"
              response="$(github_api GET "https://api.github.com/repos/${repo}/pulls?head=${owner}:${branch}&state=open")"
              python3 - "$response" <<'PY'
            import json
            import sys

            pulls = json.loads(sys.argv[1])
            if not pulls:
                raise SystemExit(1)
            pr = pulls[0]
            print(json.dumps({
                "url": pr.get("html_url"),
                "number": pr.get("number"),
            }))
            PY
              exit 0
            fi

            echo "gh shim does not support: $cmd $*" >&2
            exit 127
            """
        )
        self._exec("mkdir -p /usr/local/bin")
        for shim_path in shim_paths:
            self._sandbox.files.write(shim_path, shim)
            self._exec(f"chmod 755 {shim_path}")

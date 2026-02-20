from __future__ import annotations

import asyncio
import shutil
import tempfile

from src.sandbox.types import CommandResult, SandboxProvider, SandboxSession
from src.shared.logger import logger


class LocalSandboxSession(SandboxSession):
    def __init__(self, work_dir: str):
        self._work_dir = work_dir

    @property
    def working_dir(self) -> str:
        return self._work_dir

    async def run_command(self, cmd: str) -> CommandResult:
        proc = await asyncio.create_subprocess_shell(
            cmd,
            cwd=self._work_dir,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await proc.communicate()
        return CommandResult(
            stdout=stdout.decode("utf-8", errors="replace"),
            stderr=stderr.decode("utf-8", errors="replace"),
            exit_code=proc.returncode or 0,
        )

    async def read_file(self, path: str) -> str:
        import os

        full_path = os.path.join(self._work_dir, path)
        with open(full_path, "r") as f:
            return f.read()

    async def write_file(self, path: str, content: str) -> None:
        import os

        full_path = os.path.join(self._work_dir, path)
        os.makedirs(os.path.dirname(full_path), exist_ok=True)
        with open(full_path, "w") as f:
            f.write(content)

    async def cleanup(self) -> None:
        try:
            shutil.rmtree(self._work_dir)
            logger.debug("Sandbox cleaned up", work_dir=self._work_dir)
        except Exception as e:
            logger.warning("Failed to clean up sandbox", error=str(e), work_dir=self._work_dir)


class LocalSandboxProvider(SandboxProvider):
    async def create(self, repo_url: str, branch: str = "main") -> SandboxSession:
        work_dir = tempfile.mkdtemp(prefix="ticket-to-pr-")
        logger.info("Creating local sandbox", work_dir=work_dir, repo_url=repo_url)

        # Clone repo
        proc = await asyncio.create_subprocess_exec(
            "git", "clone", "--depth", "1", "--branch", branch, repo_url, work_dir,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await proc.communicate()

        if proc.returncode != 0:
            shutil.rmtree(work_dir, ignore_errors=True)
            raise RuntimeError(
                f"Failed to clone repo: {stderr.decode('utf-8', errors='replace')}"
            )

        logger.info("Repo cloned successfully", work_dir=work_dir)
        return LocalSandboxSession(work_dir)

    async def create_workspace(self, repos: list[tuple[str, str]]) -> SandboxSession:
        workspace_dir = tempfile.mkdtemp(prefix="ticket-to-pr-workspace-")
        logger.info("Creating workspace", workspace_dir=workspace_dir, repo_count=len(repos))

        for repo_url, branch in repos:
            # Extract owner--repo from URL like https://github.com/owner/repo.git
            repo_path = repo_url.rstrip("/").removesuffix(".git")
            parts = repo_path.split("/")
            subdir_name = f"{parts[-2]}--{parts[-1]}"
            clone_target = f"{workspace_dir}/{subdir_name}"

            proc = await asyncio.create_subprocess_exec(
                "git", "clone", "--depth", "1", "--branch", branch,
                repo_url, clone_target,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await proc.communicate()

            if proc.returncode != 0:
                shutil.rmtree(workspace_dir, ignore_errors=True)
                raise RuntimeError(
                    f"Failed to clone {repo_url}: {stderr.decode('utf-8', errors='replace')}"
                )

            logger.info("Repo cloned into workspace", subdir=subdir_name)

        return LocalSandboxSession(workspace_dir)

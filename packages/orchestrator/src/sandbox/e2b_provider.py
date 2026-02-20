from __future__ import annotations

from src.sandbox.types import CommandResult, SandboxProvider, SandboxSession
from src.shared.logger import logger


class E2BSandboxSession(SandboxSession):
    """E2B sandbox session — stub implementation."""

    def __init__(self, sandbox, work_dir: str):
        self._sandbox = sandbox
        self._work_dir = work_dir

    @property
    def working_dir(self) -> str:
        return self._work_dir

    async def run_command(self, cmd: str) -> CommandResult:
        result = self._sandbox.process.start_and_wait(cmd, cwd=self._work_dir)
        return CommandResult(
            stdout=result.stdout,
            stderr=result.stderr,
            exit_code=result.exit_code,
        )

    async def read_file(self, path: str) -> str:
        content = self._sandbox.filesystem.read(f"{self._work_dir}/{path}")
        return content

    async def write_file(self, path: str, content: str) -> None:
        self._sandbox.filesystem.write(f"{self._work_dir}/{path}", content)

    async def cleanup(self) -> None:
        try:
            self._sandbox.close()
        except Exception as e:
            logger.warning("Failed to close E2B sandbox", error=str(e))


class E2BSandboxProvider(SandboxProvider):
    """E2B sandbox provider — stub for future implementation."""

    async def create(self, repo_url: str, branch: str = "main") -> SandboxSession:
        raise NotImplementedError(
            "E2B sandbox provider is not yet fully implemented. "
            "Set SANDBOX_PROVIDER=local to use local sandboxes."
        )

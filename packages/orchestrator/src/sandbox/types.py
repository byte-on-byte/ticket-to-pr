from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass


@dataclass
class CommandResult:
    stdout: str
    stderr: str
    exit_code: int


class SandboxSession(ABC):
    @abstractmethod
    async def run_command(self, cmd: str) -> CommandResult:
        ...

    @abstractmethod
    async def read_file(self, path: str) -> str:
        ...

    @abstractmethod
    async def write_file(self, path: str, content: str) -> None:
        ...

    @abstractmethod
    async def cleanup(self) -> None:
        ...

    @property
    @abstractmethod
    def working_dir(self) -> str:
        ...


class SandboxProvider(ABC):
    @abstractmethod
    async def create(self, repo_url: str, branch: str = "main") -> SandboxSession:
        ...

    @abstractmethod
    async def create_workspace(self, repos: list[tuple[str, str]]) -> SandboxSession:
        """Create a workspace with multiple repos cloned as subdirectories.

        Args:
            repos: List of (repo_url, branch) tuples.

        Returns:
            SandboxSession with working_dir pointing to the workspace root.
            Each repo is cloned into a subdirectory named owner--repo.
        """
        ...

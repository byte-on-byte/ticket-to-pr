from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from enum import Enum
from typing import AsyncIterator, Union

FileContent = Union[str, bytes]


class EnvironmentBackend(str, Enum):
    LOCAL = "local"
    DOCKER = "docker"
    SSH = "ssh"
    E2B = "e2b"


@dataclass
class EnvironmentConfig:
    """Configuration for provisioning a DevEnvironment."""

    backend: EnvironmentBackend
    config: dict = field(default_factory=dict)  # backend-specific config (from JSONB)
    tenant_id: str = ""
    name: str = ""
    config_id: str = ""


@dataclass
class EnvironmentCapability:
    """Describes what tools/services are available in the environment."""

    has_browser: bool = False
    has_database_clients: bool = False
    has_kubernetes: bool = False
    custom_tools: list[str] = field(default_factory=list)


@dataclass
class EnvironmentInfo:
    """Information about a provisioned environment."""

    environment_id: str
    working_dir: str
    capabilities: EnvironmentCapability = field(default_factory=EnvironmentCapability)
    metadata: dict = field(default_factory=dict)  # backend-specific metadata


@dataclass
class CommandResult:
    """Result of running a command in an environment."""

    stdout: str
    stderr: str
    exit_code: int


@dataclass
class StreamChunk:
    """A chunk of streaming command output."""

    text: str
    stream: str = "stdout"  # "stdout" or "stderr"
    timestamp: float = 0.0


class DevEnvironment(ABC):
    """Abstract base class for development environments.

    A DevEnvironment encapsulates a workspace where a coding agent runs.
    It handles provisioning, workspace setup (git clone, credentials),
    command execution, and cleanup.
    """

    # --- Lifecycle ---

    @abstractmethod
    async def provision(self, config: EnvironmentConfig) -> EnvironmentInfo:
        """Provision a new environment (create container, connect SSH, etc.)."""
        ...

    @abstractmethod
    async def reconnect(self, environment_id: str) -> None:
        """Reconnect to an existing environment (for resume flows)."""
        ...

    @abstractmethod
    async def cleanup(self) -> None:
        """Tear down the environment and release resources."""
        ...

    # --- Workspace setup ---

    @abstractmethod
    async def setup_workspace(
        self,
        repos: list[tuple[str, str]],
        git_user_name: str = "ticket-to-pr[bot]",
        git_user_email: str = "ticket-to-pr[bot]@users.noreply.github.com",
        git_token: str = "",
        env_vars: dict[str, str] | None = None,
    ) -> None:
        """Clone repos and configure git credentials in the workspace.

        Args:
            repos: List of (repo_url, branch) tuples.
            git_user_name: Git user.name for commits.
            git_user_email: Git user.email for commits.
            git_token: GitHub token for pushing (stored in credential helper).
            env_vars: Additional environment variables to set.
        """
        ...

    # --- Execution ---

    @abstractmethod
    async def run_command(self, cmd: str, timeout: int = 300) -> CommandResult:
        """Run a command and wait for completion."""
        ...

    @abstractmethod
    async def run_command_streaming(
        self, cmd: str, timeout: int = 1800
    ) -> AsyncIterator[StreamChunk]:
        """Run a command with streaming output."""
        ...

    # --- File operations ---

    @abstractmethod
    async def read_file(self, path: str) -> str:
        """Read a file from the environment workspace."""
        ...

    @abstractmethod
    async def write_file(self, path: str, content: FileContent) -> None:
        """Write a file to the environment workspace."""
        ...

    # --- Health ---

    @abstractmethod
    async def heartbeat(self) -> bool:
        """Check if the environment is still alive."""
        ...

    @property
    @abstractmethod
    def working_dir(self) -> str:
        """Path to the workspace root directory."""
        ...

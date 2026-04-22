from __future__ import annotations

from dataclasses import dataclass, field

import pytest

from src.environments.types import CommandResult
from src.workers import agent_worker


@dataclass
class FakeLog:
    info_calls: list[tuple[str, dict]] = field(default_factory=list)
    warning_calls: list[tuple[str, dict]] = field(default_factory=list)
    debug_calls: list[tuple[str, dict]] = field(default_factory=list)
    error_calls: list[tuple[str, dict]] = field(default_factory=list)

    def info(self, message: str, **kwargs) -> None:
        self.info_calls.append((message, kwargs))

    def warning(self, message: str, **kwargs) -> None:
        self.warning_calls.append((message, kwargs))

    def debug(self, message: str, **kwargs) -> None:
        self.debug_calls.append((message, kwargs))

    def error(self, message: str, **kwargs) -> None:
        self.error_calls.append((message, kwargs))


class FakeEnvironment:
    def __init__(self, responses: dict[str, CommandResult]) -> None:
        self.responses = responses
        self.commands: list[str] = []
        self.working_dir = "/workspace"

    async def run_command(self, cmd: str, timeout: int = 300) -> CommandResult:
        self.commands.append(cmd)
        try:
            return self.responses[cmd]
        except KeyError as exc:
            raise AssertionError(f"Unexpected command: {cmd}") from exc


@pytest.mark.asyncio
async def test_ensure_agent_cli_prefers_user_local_install(monkeypatch: pytest.MonkeyPatch) -> None:
    async def noop_node_setup(environment, log, backend_id: str = "") -> None:  # pragma: no cover - helper
        return None

    monkeypatch.setattr(agent_worker, "_ensure_node_version_manager", noop_node_setup)

    install_cmd = agent_worker._CLI_INSTALL_COMMANDS["codex"]
    user_local_cmd = install_cmd.replace("npm install -g", "npm install -g --prefix $HOME/.local")
    env_agent_cmd = (
        'grep -q "/.local/bin" /workspace/.env.agent 2>/dev/null || '
        'echo \'export PATH="$HOME/.local/bin:$(npm config get prefix 2>/dev/null)/bin:$PATH"\' >> /workspace/.env.agent'
    )

    environment = FakeEnvironment({
        agent_worker._CLI_CHECK_COMMANDS["codex"]: CommandResult(stdout="", stderr="", exit_code=1),
        "which npm": CommandResult(stdout="/usr/bin/npm\n", stderr="", exit_code=0),
        user_local_cmd: CommandResult(stdout="installed\n", stderr="", exit_code=0),
        env_agent_cmd: CommandResult(stdout="", stderr="", exit_code=0),
    })
    log = FakeLog()

    async def run_sequence(cmd: str, timeout: int = 300) -> CommandResult:
        if cmd == agent_worker._CLI_CHECK_COMMANDS["codex"] and environment.commands.count(cmd) >= 1:
            environment.commands.append(cmd)
            return CommandResult(stdout="/home/user/.local/bin/codex\n", stderr="", exit_code=0)
        return await FakeEnvironment.run_command(environment, cmd, timeout)

    environment.run_command = run_sequence  # type: ignore[method-assign]

    await agent_worker._ensure_agent_cli(environment, "codex", log)

    assert user_local_cmd in environment.commands
    assert install_cmd not in environment.commands
    assert "sudo " + install_cmd not in environment.commands
    assert any(
        call[1].get("strategy") == "user-local"
        for call in log.info_calls
        if call[0] == "Installing agent CLI"
    )


@pytest.mark.asyncio
async def test_ensure_agent_cli_falls_back_to_global_when_user_local_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def noop_node_setup(environment, log, backend_id: str = "") -> None:  # pragma: no cover - helper
        return None

    monkeypatch.setattr(agent_worker, "_ensure_node_version_manager", noop_node_setup)

    install_cmd = agent_worker._CLI_INSTALL_COMMANDS["codex"]
    user_local_cmd = install_cmd.replace("npm install -g", "npm install -g --prefix $HOME/.local")
    env_agent_cmd = (
        'grep -q "/.local/bin" /workspace/.env.agent 2>/dev/null || '
        'echo \'export PATH="$HOME/.local/bin:$(npm config get prefix 2>/dev/null)/bin:$PATH"\' >> /workspace/.env.agent'
    )

    environment = FakeEnvironment({
        agent_worker._CLI_CHECK_COMMANDS["codex"]: CommandResult(stdout="", stderr="", exit_code=1),
        "which npm": CommandResult(stdout="/usr/bin/npm\n", stderr="", exit_code=0),
        user_local_cmd: CommandResult(stdout="", stderr="permission denied", exit_code=1),
        install_cmd: CommandResult(stdout="installed globally\n", stderr="", exit_code=0),
        env_agent_cmd: CommandResult(stdout="", stderr="", exit_code=0),
    })
    log = FakeLog()

    async def run_sequence(cmd: str, timeout: int = 300) -> CommandResult:
        if cmd == agent_worker._CLI_CHECK_COMMANDS["codex"] and environment.commands.count(cmd) >= 1:
            environment.commands.append(cmd)
            return CommandResult(stdout="/usr/local/bin/codex\n", stderr="", exit_code=0)
        return await FakeEnvironment.run_command(environment, cmd, timeout)

    environment.run_command = run_sequence  # type: ignore[method-assign]

    await agent_worker._ensure_agent_cli(environment, "codex", log)

    assert environment.commands.index(user_local_cmd) < environment.commands.index(install_cmd)
    assert any(
        call[0] == "Install strategy failed" and call[1].get("strategy") == "user-local"
        for call in log.warning_calls
    )
    assert any(
        call[0] == "Agent CLI installed" and call[1].get("strategy") == "global"
        for call in log.info_calls
    )

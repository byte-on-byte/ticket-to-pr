import os
import sys
import types
import importlib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
import pytest

from src.environments.types import (
    CommandResult,
    EnvironmentBackend,
    EnvironmentConfig,
    EnvironmentCapability,
)
from src.environments.factory import get_environment
from src.environments.local_backend import LocalEnvironment


# ── Types ─────────────────────────────────────────────────────────────

def test_environment_backend_enum():
    assert EnvironmentBackend.LOCAL == "local"
    assert EnvironmentBackend.DOCKER == "docker"
    assert EnvironmentBackend.SSH == "ssh"
    assert EnvironmentBackend.E2B == "e2b"


def test_environment_config_defaults():
    config = EnvironmentConfig(backend=EnvironmentBackend.LOCAL)
    assert config.config == {}
    assert config.tenant_id == ""
    assert config.name == ""


def test_command_result():
    result = CommandResult(stdout="hello", stderr="", exit_code=0)
    assert result.stdout == "hello"
    assert result.exit_code == 0


def test_environment_capability_defaults():
    cap = EnvironmentCapability()
    assert not cap.has_browser
    assert not cap.has_database_clients
    assert not cap.has_kubernetes
    assert cap.custom_tools == []


# ── Factory ───────────────────────────────────────────────────────────

def test_factory_returns_local():
    config = EnvironmentConfig(backend=EnvironmentBackend.LOCAL)
    env = get_environment(config)
    assert isinstance(env, LocalEnvironment)


def test_factory_raises_for_unknown():
    config = EnvironmentConfig(backend="nonexistent")
    with pytest.raises(ValueError, match="Unknown environment backend"):
        get_environment(config)


# ── Local backend ─────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_local_provision_creates_temp_dir():
    env = LocalEnvironment()
    config = EnvironmentConfig(backend=EnvironmentBackend.LOCAL)

    info = await env.provision(config)

    assert info.environment_id != ""
    assert os.path.isdir(info.working_dir)
    assert info.metadata["backend"] == "local"

    await env.cleanup()
    assert not os.path.exists(info.working_dir)


@pytest.mark.asyncio
async def test_local_run_command():
    env = LocalEnvironment()
    config = EnvironmentConfig(backend=EnvironmentBackend.LOCAL)
    await env.provision(config)

    result = await env.run_command("echo hello")
    assert result.stdout.strip() == "hello"
    assert result.exit_code == 0

    await env.cleanup()


@pytest.mark.asyncio
async def test_local_run_command_timeout():
    env = LocalEnvironment()
    config = EnvironmentConfig(backend=EnvironmentBackend.LOCAL)
    await env.provision(config)

    result = await env.run_command("sleep 10", timeout=1)
    assert result.exit_code == 124
    assert "timed out" in result.stderr

    await env.cleanup()


@pytest.mark.asyncio
async def test_local_read_write_file():
    env = LocalEnvironment()
    config = EnvironmentConfig(backend=EnvironmentBackend.LOCAL)
    await env.provision(config)

    await env.write_file("test.txt", "hello world")
    content = await env.read_file("test.txt")
    assert content == "hello world"

    await env.cleanup()


@pytest.mark.asyncio
async def test_local_write_file_creates_dirs():
    env = LocalEnvironment()
    config = EnvironmentConfig(backend=EnvironmentBackend.LOCAL)
    await env.provision(config)

    await env.write_file("sub/dir/test.txt", "nested content")
    content = await env.read_file("sub/dir/test.txt")
    assert content == "nested content"

    await env.cleanup()


@pytest.mark.asyncio
async def test_local_heartbeat():
    env = LocalEnvironment()
    config = EnvironmentConfig(backend=EnvironmentBackend.LOCAL)
    await env.provision(config)

    assert await env.heartbeat() is True

    await env.cleanup()
    assert await env.heartbeat() is False


@pytest.mark.asyncio
async def test_local_setup_workspace_writes_agent_env(monkeypatch, tmp_path: Path):
    env = LocalEnvironment()
    env._work_dir = str(tmp_path)
    monkeypatch.setattr(env, "run_command", AsyncMock(return_value=CommandResult(stdout="", stderr="", exit_code=0)))

    await env.setup_workspace(repos=[], git_token="gh-token")

    env_file = tmp_path / ".env.agent"
    assert env_file.exists()
    content = env_file.read_text()
    assert "export GIT_CONFIG_GLOBAL=" in content
    assert "export GIT_AUTHOR_NAME='ticket-to-pr[bot]'" in content
    assert "export GIT_AUTHOR_EMAIL='ticket-to-pr[bot]@users.noreply.github.com'" in content
    assert "export GITHUB_TOKEN=gh-token" in content
    assert "export GH_TOKEN=gh-token" in content


@pytest.mark.asyncio
async def test_e2b_setup_workspace_writes_agent_env_and_gh_shim():
    pytest.importorskip("e2b_code_interpreter", reason="e2b SDK is required for E2B environment tests")
    from src.environments.e2b_backend import E2BEnvironment

    class FakeFiles:
        def __init__(self) -> None:
            self.writes: dict[str, str] = {}

        def write(self, path: str, content) -> None:
            self.writes[path] = content.decode() if isinstance(content, bytes) else str(content)

    class FakeCommands:
        def __init__(self) -> None:
            self.commands: list[str] = []

        def run(self, cmd: str, timeout=None):
            self.commands.append(cmd)
            if cmd == "command -v gh >/dev/null 2>&1":
                return SimpleNamespace(stdout="", stderr="", exit_code=1)
            return SimpleNamespace(stdout="", stderr="", exit_code=0)

    class FakeSandbox:
        def __init__(self) -> None:
            self.files = FakeFiles()
            self.commands = FakeCommands()

    env = E2BEnvironment()
    env._sandbox = FakeSandbox()

    await env.setup_workspace(repos=[], git_token="gh-token")

    env_file = env._sandbox.files.writes["/home/user/workspace/.env.agent"]
    assert 'export PATH="/home/user/.local/bin:/usr/local/bin:$PATH"' in env_file
    assert "export GIT_CONFIG_GLOBAL=/home/user/.gitconfig" in env_file
    assert "export GIT_AUTHOR_NAME='ticket-to-pr[bot]'" in env_file
    assert "export GITHUB_TOKEN=gh-token" in env_file
    assert "export GH_TOKEN=gh-token" in env_file

    gh_shim = env._sandbox.files.writes["/home/user/.local/bin/gh"]
    system_gh_shim = env._sandbox.files.writes["/usr/local/bin/gh"]
    assert "gh shim does not support" in gh_shim
    assert "github_api() {" in gh_shim
    assert system_gh_shim == gh_shim
    assert any(cmd == "chmod 755 /home/user/.local/bin/gh" for cmd in env._sandbox.commands.commands)
    assert any(cmd == "chmod 755 /usr/local/bin/gh" for cmd in env._sandbox.commands.commands)


@pytest.mark.asyncio
async def test_local_reconnect():
    env1 = LocalEnvironment()
    config = EnvironmentConfig(backend=EnvironmentBackend.LOCAL)
    info = await env1.provision(config)

    # Write a file so we can verify reconnect
    await env1.write_file("marker.txt", "reconnect-test")

    # Reconnect with a new instance
    env2 = LocalEnvironment()
    await env2.reconnect(info.environment_id)

    content = await env2.read_file("marker.txt")
    assert content == "reconnect-test"

    await env1.cleanup()


@pytest.mark.asyncio
async def test_ssh_reconnect_uses_configured_workspace_base(monkeypatch):
    fake_asyncssh = types.SimpleNamespace(
        SSHClientConnection=object,
        TimeoutError=type("TimeoutError", (Exception,), {}),
        BreakReceived=type("BreakReceived", (Exception,), {}),
        PIPE=object(),
        connect=AsyncMock(),
        import_private_key=lambda key: key,
    )
    monkeypatch.setitem(sys.modules, "asyncssh", fake_asyncssh)

    ssh_module = importlib.import_module("src.environments.ssh_backend")
    ssh_module = importlib.reload(ssh_module)
    SSHEnvironment = ssh_module.SSHEnvironment

    env = SSHEnvironment()
    env.configure({
        "host": "builder.internal",
        "username": "ubuntu",
        "workspace_base": "/srv/ticket-workspaces",
    })

    fake_conn = AsyncMock()
    fake_conn.run = AsyncMock(return_value=SimpleNamespace(returncode=0))
    monkeypatch.setattr(env, "_ssh_connect", AsyncMock(return_value=fake_conn))

    await env.reconnect("ssh-abc123")

    assert env.working_dir == "/srv/ticket-workspaces/abc123"
    fake_conn.run.assert_awaited_once_with("test -d /srv/ticket-workspaces/abc123")

import asyncio
import os
import pytest

from src.environments.types import (
    CommandResult,
    DevEnvironment,
    EnvironmentBackend,
    EnvironmentConfig,
    EnvironmentCapability,
    EnvironmentInfo,
    StreamChunk,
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

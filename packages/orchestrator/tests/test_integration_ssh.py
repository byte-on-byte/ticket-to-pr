"""Integration tests for the SSH backend.

These tests connect to a real EC2 instance and exercise the full
DevEnvironment lifecycle: provision → workspace setup → command execution
→ file I/O → heartbeat → cleanup.

Run with:
    python -m pytest tests/test_integration_ssh.py -v -s

Requires SSH access to the configured host (uses default SSH key).
"""

from __future__ import annotations

import os

import pytest
pytest.importorskip("asyncssh", reason="asyncssh is required for live SSH integration tests")
from src.environments.types import EnvironmentBackend, EnvironmentConfig
from src.environments.ssh_backend import SSHEnvironment


# ── Config ───────────────────────────────────────────────────────────

RUN_LIVE_SSH_TESTS = os.environ.get("RUN_LIVE_SSH_TESTS") == "1"
SSH_HOST = os.environ.get("SSH_TEST_HOST", "")
SSH_PORT = int(os.environ.get("SSH_TEST_PORT", "22"))
SSH_USER = os.environ.get("SSH_TEST_USER", "")
# A small public repo for clone testing
TEST_REPO = "https://github.com/octocat/Hello-World.git"
TEST_BRANCH = "master"


def _make_config(**overrides) -> EnvironmentConfig:
    config = {
        "host": SSH_HOST,
        "port": SSH_PORT,
        "username": SSH_USER,
        # No private_key — let asyncssh auto-discover from ~/.ssh/
    }
    config.update(overrides)
    return EnvironmentConfig(
        backend=EnvironmentBackend.SSH,
        config=config,
        tenant_id="test",
    )


pytestmark = pytest.mark.skipif(
    not RUN_LIVE_SSH_TESTS or not SSH_HOST or not SSH_USER,
    reason=(
        "Set RUN_LIVE_SSH_TESTS=1 plus SSH_TEST_HOST and SSH_TEST_USER "
        "to run live SSH integration tests"
    ),
)


# ── Tests ────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_ssh_provision_and_cleanup():
    """Provision creates remote workspace dir, cleanup removes it."""
    env = SSHEnvironment()
    config = _make_config()

    info = await env.provision(config)

    assert info.environment_id.startswith("ssh-")
    assert info.working_dir != ""
    assert info.metadata["backend"] == "ssh"
    assert info.metadata["host"] == SSH_HOST

    # Verify remote dir exists
    result = await env.run_command("pwd")
    assert result.exit_code == 0
    assert info.working_dir.split("/")[-1] in result.stdout

    await env.cleanup()


@pytest.mark.asyncio
async def test_ssh_run_command():
    """Basic command execution on remote host."""
    env = SSHEnvironment()
    config = _make_config()
    await env.provision(config)

    try:
        # Simple echo
        result = await env.run_command("echo hello-ssh-test")
        assert result.exit_code == 0
        assert "hello-ssh-test" in result.stdout

        # Command with exit code
        result = await env.run_command("false")
        assert result.exit_code != 0

        # Multi-line output
        result = await env.run_command("echo line1 && echo line2 && echo line3")
        assert result.exit_code == 0
        lines = result.stdout.strip().split("\n")
        assert len(lines) == 3

        # Environment variable
        result = await env.run_command("echo $HOME")
        assert result.exit_code == 0
        assert result.stdout.strip() != ""

    finally:
        await env.cleanup()


@pytest.mark.asyncio
async def test_ssh_write_and_read_file():
    """Write and read files on the remote host."""
    env = SSHEnvironment()
    config = _make_config()
    await env.provision(config)

    try:
        # Simple write/read
        await env.write_file("test.txt", "hello from integration test")
        content = await env.read_file("test.txt")
        assert content == "hello from integration test"

        # Nested directory
        await env.write_file("sub/dir/nested.txt", "nested content works")
        content = await env.read_file("sub/dir/nested.txt")
        assert content == "nested content works"

        # File with special characters
        special_content = 'line1\nline2\n"quotes" and $vars and `backticks`'
        await env.write_file("special.txt", special_content)
        content = await env.read_file("special.txt")
        assert content == special_content

        # Read nonexistent file
        with pytest.raises(FileNotFoundError):
            await env.read_file("nonexistent.txt")

    finally:
        await env.cleanup()


@pytest.mark.asyncio
async def test_ssh_heartbeat():
    """Heartbeat returns True when connected."""
    env = SSHEnvironment()
    config = _make_config()
    await env.provision(config)

    assert await env.heartbeat() is True

    await env.cleanup()
    assert await env.heartbeat() is False


@pytest.mark.asyncio
async def test_ssh_setup_workspace_clone():
    """Workspace setup clones repos into the remote workspace."""
    env = SSHEnvironment()
    config = _make_config()
    await env.provision(config)

    try:
        await env.setup_workspace(
            repos=[(TEST_REPO, TEST_BRANCH)],
        )

        # Verify repo was cloned
        result = await env.run_command("ls -d octocat--Hello-World")
        assert result.exit_code == 0
        assert "octocat--Hello-World" in result.stdout

        # Verify it's a git repo
        result = await env.run_command("cd octocat--Hello-World && git log --oneline -1")
        assert result.exit_code == 0
        assert result.stdout.strip() != ""

    finally:
        await env.cleanup()


@pytest.mark.asyncio
async def test_ssh_command_timeout():
    """Commands that exceed timeout are handled gracefully."""
    env = SSHEnvironment()
    config = _make_config()
    await env.provision(config)

    try:
        result = await env.run_command("sleep 30", timeout=2)
        assert result.exit_code == 124
        assert "timed out" in result.stderr.lower()

    finally:
        await env.cleanup()


@pytest.mark.asyncio
async def test_ssh_mock_agent_flow():
    """Simulate the mock agent flow: write prompt, run mock agent, read result."""
    env = SSHEnvironment()
    config = _make_config()
    await env.provision(config)

    try:
        # Write prompt (like environment_agent does)
        prompt = "Fix the bug in the login page where the form submits twice"
        await env.write_file("_prompt.md", prompt)

        # Verify prompt was written
        content = await env.read_file("_prompt.md")
        assert "login page" in content

        # Run mock agent command (same as mock backend in environment_agent.py)
        mock_cmd = (
            'echo "Mock agent running..." && '
            'echo \'{"outcome": "pr_created", "prUrl": "https://github.com/test/repo/pull/1", '
            '"prUrls": {"test/repo": "https://github.com/test/repo/pull/1"}}\' '
            '> _result.json && echo "Mock agent done"'
        )
        result = await env.run_command(mock_cmd)
        assert result.exit_code == 0
        assert "Mock agent done" in result.stdout

        # Read result (like detect_outcome does)
        import json
        raw = await env.read_file("_result.json")
        outcome = json.loads(raw)
        assert outcome["outcome"] == "pr_created"
        assert "pull/1" in outcome["prUrl"]

    finally:
        await env.cleanup()


@pytest.mark.asyncio
async def test_ssh_working_dir_isolation():
    """Each provisioned environment gets its own workspace directory."""
    env1 = SSHEnvironment()
    env2 = SSHEnvironment()
    config = _make_config()

    info1 = await env1.provision(config)
    info2 = await env2.provision(config)

    try:
        assert info1.working_dir != info2.working_dir
        assert info1.environment_id != info2.environment_id

        # Write to env1, verify not visible in env2
        await env1.write_file("env1.txt", "env1 data")
        with pytest.raises(FileNotFoundError):
            await env2.read_file("env1.txt")

    finally:
        await env1.cleanup()
        await env2.cleanup()

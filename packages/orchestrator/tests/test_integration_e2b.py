"""Integration tests for the E2B backend.

These tests create real E2B cloud sandboxes and exercise the full
DevEnvironment lifecycle: provision → workspace setup → command execution
→ file I/O → heartbeat → cleanup.

Run with:
    E2B_API_KEY=e2b_xxx python -m pytest tests/test_integration_e2b.py -v -s

Requires a valid E2B API key.
"""

from __future__ import annotations

import os
import json

import pytest
pytest.importorskip("e2b_code_interpreter", reason="e2b SDK is required for live E2B integration tests")

from src.environments.types import EnvironmentBackend, EnvironmentConfig
from src.environments.e2b_backend import E2BEnvironment


# ── Config ───────────────────────────────────────────────────────────

RUN_LIVE_E2B_TESTS = os.environ.get("RUN_LIVE_E2B_TESTS") == "1"
E2B_API_KEY = os.environ.get("E2B_API_KEY", "")

# A small public repo for clone testing
TEST_REPO = "https://github.com/octocat/Hello-World.git"
TEST_BRANCH = "master"


def _make_config(**overrides) -> EnvironmentConfig:
    config = {
        "api_key": E2B_API_KEY,
        "timeout_seconds": 300,  # 5 min sandbox for tests
    }
    config.update(overrides)
    return EnvironmentConfig(
        backend=EnvironmentBackend.E2B,
        config=config,
        tenant_id="test",
    )


# Skip all tests if no API key
pytestmark = pytest.mark.skipif(
    not RUN_LIVE_E2B_TESTS or not E2B_API_KEY,
    reason="Set RUN_LIVE_E2B_TESTS=1 and E2B_API_KEY to run live E2B integration tests",
)


# ── Tests ────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_e2b_provision_and_cleanup():
    """Provision creates E2B sandbox, cleanup closes it."""
    env = E2BEnvironment()
    config = _make_config()

    info = await env.provision(config)

    assert info.environment_id.startswith("e2b-")
    assert info.working_dir == "/home/user/workspace"
    assert info.metadata["backend"] == "e2b"
    assert info.metadata["sandbox_id"] != ""

    await env.cleanup()


@pytest.mark.asyncio
async def test_e2b_run_command():
    """Basic command execution in E2B sandbox."""
    env = E2BEnvironment()
    config = _make_config()
    await env.provision(config)

    try:
        # Simple echo
        result = await env.run_command("echo hello-e2b-test")
        assert result.exit_code == 0
        assert "hello-e2b-test" in result.stdout

        # Command with exit code
        result = await env.run_command("false")
        assert result.exit_code != 0

        # Multi-line output
        result = await env.run_command("echo line1 && echo line2 && echo line3")
        assert result.exit_code == 0
        assert "line1" in result.stdout
        assert "line3" in result.stdout

        # Check what's installed
        result = await env.run_command("git --version")
        assert result.exit_code == 0
        assert "git version" in result.stdout

    finally:
        await env.cleanup()


@pytest.mark.asyncio
async def test_e2b_write_and_read_file():
    """Write and read files in E2B sandbox."""
    env = E2BEnvironment()
    config = _make_config()
    await env.provision(config)

    try:
        # Simple write/read
        await env.write_file("test.txt", "hello from e2b integration test")
        content = await env.read_file("test.txt")
        assert content == "hello from e2b integration test"

        # Multi-line content
        multi = "line1\nline2\nline3\n"
        await env.write_file("multi.txt", multi)
        content = await env.read_file("multi.txt")
        assert content == multi

    finally:
        await env.cleanup()


@pytest.mark.asyncio
async def test_e2b_heartbeat():
    """Heartbeat returns True when sandbox is alive."""
    env = E2BEnvironment()
    config = _make_config()
    await env.provision(config)

    assert await env.heartbeat() is True

    await env.cleanup()
    assert await env.heartbeat() is False


@pytest.mark.asyncio
async def test_e2b_setup_workspace_clone():
    """Workspace setup clones repos into E2B sandbox."""
    env = E2BEnvironment()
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
async def test_e2b_mock_agent_flow():
    """Simulate the mock agent flow in E2B sandbox."""
    env = E2BEnvironment()
    config = _make_config()
    await env.provision(config)

    try:
        # Write prompt
        prompt = "Fix the bug in the login page"
        await env.write_file("_prompt.md", prompt)

        # Verify prompt
        content = await env.read_file("_prompt.md")
        assert "login page" in content

        # Run mock agent
        mock_cmd = (
            'echo "Mock agent running..." && '
            'echo \'{"outcome": "resolved", "response": "The bug is in the event handler."}\' '
            '> _result.json && echo "Mock agent done"'
        )
        result = await env.run_command(mock_cmd)
        assert result.exit_code == 0

        # Read result
        raw = await env.read_file("_result.json")
        outcome = json.loads(raw)
        assert outcome["outcome"] == "resolved"
        assert "event handler" in outcome["response"]

    finally:
        await env.cleanup()


@pytest.mark.asyncio
async def test_e2b_tools_available():
    """Check what tools are available in the default E2B sandbox."""
    env = E2BEnvironment()
    config = _make_config()
    await env.provision(config)

    try:
        tools = {}
        for tool in ["git", "node", "npm", "python3", "pip3", "curl", "gh"]:
            result = await env.run_command(f"which {tool} 2>/dev/null && {tool} --version 2>&1 | head -1 || true")
            tools[tool] = {
                "available": tool in result.stdout,
                "output": result.stdout.strip()[:100],
            }

        print("\n=== E2B sandbox tools ===")
        for tool, info in tools.items():
            status = "OK" if info["available"] else "MISSING"
            print(f"  {tool}: {status} — {info['output']}")

        # Git must be available
        assert tools["git"]["available"], "git is required in E2B sandbox"

    finally:
        await env.cleanup()

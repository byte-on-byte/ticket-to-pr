import json
import pytest
from unittest.mock import AsyncMock

from src.stages.result_collection import detect_outcome, collect_pr_details
from src.environments.types import CommandResult


@pytest.fixture
def mock_env():
    env = AsyncMock()
    env.working_dir = "/workspace"
    return env


# ── detect_outcome ────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_detect_outcome_reads_result_json(mock_env):
    mock_env.read_file.return_value = json.dumps({
        "outcome": "pr_created",
        "prUrls": {"org/repo": "https://github.com/org/repo/pull/1"},
    })

    result = await detect_outcome(mock_env)
    assert result["outcome"] == "pr_created"
    assert "org/repo" in result["prUrls"]


@pytest.mark.asyncio
async def test_detect_outcome_resolved(mock_env):
    mock_env.read_file.return_value = json.dumps({
        "outcome": "resolved",
        "response": "You need to set DATABASE_URL env var.",
    })

    result = await detect_outcome(mock_env)
    assert result["outcome"] == "resolved"
    assert "DATABASE_URL" in result["response"]


@pytest.mark.asyncio
async def test_detect_outcome_needs_input(mock_env):
    mock_env.read_file.return_value = json.dumps({
        "outcome": "needs_input",
        "question": "Which database version are you using?",
    })

    result = await detect_outcome(mock_env)
    assert result["outcome"] == "needs_input"
    assert "database version" in result["question"]


@pytest.mark.asyncio
async def test_detect_outcome_fallback_on_missing_file(mock_env):
    mock_env.read_file.side_effect = FileNotFoundError("_result.json not found")
    mock_env.run_command.return_value = CommandResult(stdout="", stderr="", exit_code=1)

    result = await detect_outcome(mock_env)
    assert result["outcome"] == "failed"
    assert "readable _result.json" in result["error"]
    mock_env.run_command.assert_not_called()


@pytest.mark.asyncio
async def test_detect_outcome_fallback_on_backend_specific_missing_file_error(mock_env):
    mock_env.read_file.side_effect = RuntimeError(
        "path '/home/user/workspace/_result.json' does not exist"
    )
    mock_env.run_command.return_value = CommandResult(stdout="", stderr="", exit_code=1)

    result = await detect_outcome(mock_env)
    assert result["outcome"] == "failed"


@pytest.mark.asyncio
async def test_detect_outcome_fallback_on_invalid_json(mock_env):
    mock_env.read_file.return_value = "not valid json"
    mock_env.run_command.return_value = CommandResult(stdout="", stderr="", exit_code=1)

    result = await detect_outcome(mock_env)
    assert result["outcome"] == "failed"


@pytest.mark.asyncio
async def test_detect_outcome_repairs_multiline_response_json(mock_env):
    mock_env.read_file.return_value = (
        '{"outcome":"answered","response":"Line 1\nLine 2\n'
        'Line 3","classification":"unknown"}'
    )

    result = await detect_outcome(mock_env)

    assert result["outcome"] == "answered"
    assert result["response"] == "Line 1\nLine 2\nLine 3"
    assert result["classification"] == "unknown"


@pytest.mark.asyncio
async def test_detect_outcome_prefers_explicit_phase1_result_path(mock_env):
    async def fake_read_file(path: str) -> str:
        if path == ".ttpr/runtime-123/artifacts/result.json":
            return json.dumps({"outcome": "resolved", "response": "phase1 ok"})
        raise FileNotFoundError(path)

    mock_env.read_file.side_effect = fake_read_file

    result = await detect_outcome(
        mock_env,
        result_paths=(".ttpr/runtime-123/artifacts/result.json", "_result.json"),
    )
    assert result["outcome"] == "resolved"
    assert result["response"] == "phase1 ok"


@pytest.mark.asyncio
async def test_detect_outcome_retries_until_result_file_appears(mock_env):
    attempts = 0

    async def fake_read_file(path: str) -> str:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise FileNotFoundError(path)
        return json.dumps({"outcome": "answered", "response": "ready"})

    mock_env.read_file.side_effect = fake_read_file

    result = await detect_outcome(
        mock_env,
        retry_delay_seconds=0,
    )

    assert result["outcome"] == "answered"
    assert result["response"] == "ready"
    assert attempts == 2


@pytest.mark.asyncio
async def test_detect_outcome_retries_until_partial_json_finishes_writing(mock_env):
    attempts = 0

    async def fake_read_file(path: str) -> str:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return '{"outcome":"answered","response":"partial'
        return json.dumps({"outcome": "answered", "response": "complete"})

    mock_env.read_file.side_effect = fake_read_file

    result = await detect_outcome(
        mock_env,
        retry_delay_seconds=0,
    )

    assert result["outcome"] == "answered"
    assert result["response"] == "complete"
    assert attempts == 2


# ── collect_pr_details ────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_collect_pr_details(mock_env):
    # Mock gh pr view
    mock_env.run_command.side_effect = [
        # gh pr view
        CommandResult(
            stdout=json.dumps({"url": "https://github.com/org/repo/pull/42", "number": 42}),
            stderr="",
            exit_code=0,
        ),
        # git log
        CommandResult(
            stdout="abc123|fix: typo|bot\ndef456|feat: add button|bot",
            stderr="",
            exit_code=0,
        ),
        # git diff --name-status
        CommandResult(
            stdout="M\tsrc/index.ts\nA\tsrc/new.ts",
            stderr="",
            exit_code=0,
        ),
    ]

    result = await collect_pr_details(mock_env, ["org/repo"], "ticket-to-pr/abc123")

    assert result["prUrls"]["org/repo"] == "https://github.com/org/repo/pull/42"
    assert result["prNumbers"]["org/repo"] == 42
    assert len(result["commits"]["org/repo"]) == 2
    assert len(result["filesChangedSummary"]["org/repo"]) == 2

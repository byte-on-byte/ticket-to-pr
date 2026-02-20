import pytest
from unittest.mock import AsyncMock, MagicMock, patch

from src.pipeline.types import PipelineContext
from src.stages.validation import ValidationStage


@pytest.fixture
def mock_sandbox():
    session = AsyncMock()
    session.run_command = AsyncMock()
    return session


def _make_mock_registry(repo_configs=None):
    """Create a mock tenant-scoped RepoRegistry."""
    mock = MagicMock()
    mock.load = AsyncMock()
    configs = repo_configs or {}
    mock.get_repo_config = MagicMock(side_effect=lambda name: configs.get(name, {}))
    return mock


@pytest.mark.asyncio
async def test_detects_sensitive_files(mock_sandbox):
    stage = ValidationStage()
    ctx = PipelineContext(
        ticket_id="test-123",
        tenant_id="acme",
        files_changed={
            "acme/web-app": [
                {"path": ".env", "content": "SECRET=abc", "status": "added"},
                {"path": "src/index.ts", "content": "console.log('hello')", "status": "modified"},
            ],
        },
        sandbox_session=mock_sandbox,
        repo_registry=_make_mock_registry(),
    )

    result = await stage.execute(ctx)

    assert result.error is not None
    assert ".env" in result.error


@pytest.mark.asyncio
async def test_detects_too_many_files(mock_sandbox):
    stage = ValidationStage()
    files = [
        {"path": f"file{i}.ts", "content": "x", "status": "modified"}
        for i in range(25)
    ]
    ctx = PipelineContext(
        ticket_id="test-123",
        tenant_id="acme",
        files_changed={"acme/web-app": files},
        sandbox_session=mock_sandbox,
        repo_registry=_make_mock_registry(),
    )

    result = await stage.execute(ctx)

    assert result.error is not None
    assert "Too many files" in result.error


@pytest.mark.asyncio
async def test_detects_large_files(mock_sandbox):
    stage = ValidationStage()
    ctx = PipelineContext(
        ticket_id="test-123",
        tenant_id="acme",
        files_changed={
            "acme/web-app": [
                {"path": "big.ts", "content": "x" * 200_000, "status": "modified"},
            ],
        },
        sandbox_session=mock_sandbox,
        repo_registry=_make_mock_registry(),
    )

    result = await stage.execute(ctx)

    assert result.error is not None
    assert "too large" in result.error.lower()


@pytest.mark.asyncio
async def test_detects_binary_content(mock_sandbox):
    stage = ValidationStage()
    ctx = PipelineContext(
        ticket_id="test-123",
        tenant_id="acme",
        files_changed={
            "acme/web-app": [
                {"path": "image.png", "content": "header\x00binary", "status": "added"},
            ],
        },
        sandbox_session=mock_sandbox,
        repo_registry=_make_mock_registry(),
    )

    result = await stage.execute(ctx)

    assert result.error is not None
    assert "Binary" in result.error


@pytest.mark.asyncio
async def test_valid_changes_pass(mock_sandbox):
    stage = ValidationStage()
    mock_registry = _make_mock_registry(repo_configs={
        "acme/web-app": {
            "name": "acme/web-app",
            "lint_command": None,
            "test_command": None,
        },
    })
    ctx = PipelineContext(
        ticket_id="test-123",
        tenant_id="acme",
        target_repos=["acme/web-app"],
        files_changed={
            "acme/web-app": [
                {"path": "src/index.ts", "content": "console.log('fixed')", "status": "modified"},
            ],
        },
        sandbox_session=mock_sandbox,
        repo_registry=mock_registry,
    )

    result = await stage.execute(ctx)

    assert result.error is None
    assert result.lint_passed is True
    assert result.tests_passed is True


@pytest.mark.asyncio
async def test_should_run_only_with_files():
    stage = ValidationStage()

    ctx_no_files = PipelineContext(ticket_id="test-123", files_changed={})
    assert await stage.should_run(ctx_no_files) is False

    ctx_empty_repo = PipelineContext(
        ticket_id="test-123",
        files_changed={"acme/web-app": []},
    )
    assert await stage.should_run(ctx_empty_repo) is False

    ctx_with_files = PipelineContext(
        ticket_id="test-123",
        files_changed={
            "acme/web-app": [{"path": "a.ts", "content": "x", "status": "modified"}],
        },
    )
    assert await stage.should_run(ctx_with_files) is True

import pytest
from unittest.mock import patch, MagicMock, AsyncMock

from src.pipeline.types import PipelineContext, TicketClassification
from src.stages.repo_resolver import RepoResolverStage


SAMPLE_REPOS = [
    {
        "name": "acme/web-app",
        "description": "Main web application",
        "default_branch": "main",
        "profile": {
            "purpose": "Main web application",
            "tech_stack": ["React", "TypeScript"],
            "common_issue_types": ["UI bugs"],
        },
        "lint_command": "npm run lint",
        "test_command": "npm test",
    },
    {
        "name": "acme/api-server",
        "description": "Backend API server",
        "default_branch": "main",
        "profile": {
            "purpose": "Backend API server",
            "tech_stack": ["Node.js", "Express"],
            "common_issue_types": ["API errors"],
        },
        "lint_command": None,
        "test_command": "npm test",
    },
]


def _make_mock_registry(repos=None):
    """Create a mock RepoRegistry with the given repos."""
    mock = MagicMock()
    mock.repos = repos if repos is not None else SAMPLE_REPOS
    mock.load = AsyncMock()
    mock.llm_resolve_multi = AsyncMock()
    mock.get_repo_config = MagicMock(side_effect=lambda name: next(
        (r for r in mock.repos if r["name"] == name), None
    ))
    return mock


class TestRepoResolverStage:
    @pytest.mark.asyncio
    async def test_always_runs(self):
        stage = RepoResolverStage()
        for classification in TicketClassification:
            ctx = PipelineContext(classification=classification)
            assert await stage.should_run(ctx) is True

    @pytest.mark.asyncio
    async def test_single_repo_auto_select(self):
        """When tenant has only one repo, auto-select it without LLM call."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-123",
            tenant_id="acme",
            classification=TicketClassification.BUG,
            tags=["web-app"],
        )

        mock_registry = _make_mock_registry(repos=[SAMPLE_REPOS[0]])

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.target_repos == ["acme/web-app"]
        assert result.repo_resolution_methods == {"acme/web-app": "single"}
        # LLM should NOT have been called
        mock_registry.llm_resolve_multi.assert_not_called()
        # Registry should be stored on context
        assert result.repo_registry is mock_registry

    @pytest.mark.asyncio
    async def test_llm_resolution_multi(self):
        """When multiple repos, use LLM to resolve. Accept repos with confidence >= 0.6."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-456",
            tenant_id="acme",
            classification=TicketClassification.BUG,
            tags=["ui-issue"],
        )

        mock_registry = _make_mock_registry()
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.9),
            ("acme/api-server", 0.7),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.target_repos == ["acme/web-app", "acme/api-server"]
        assert result.repo_resolution_methods == {
            "acme/web-app": "llm",
            "acme/api-server": "llm",
        }

    @pytest.mark.asyncio
    async def test_llm_filters_low_confidence(self):
        """Repos below 0.6 confidence should be filtered out."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-789",
            tenant_id="acme",
            classification=TicketClassification.BUG,
            tags=["unknown"],
        )

        mock_registry = _make_mock_registry()
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/api-server", 0.8),
            ("acme/web-app", 0.3),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.target_repos == ["acme/api-server"]
        assert result.repo_resolution_methods == {"acme/api-server": "llm"}

    @pytest.mark.asyncio
    async def test_fallback_when_all_low_confidence(self):
        """When all repos have low confidence, fall back to first repo."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-999",
            tenant_id="acme",
            classification=TicketClassification.BUG,
            tags=["random"],
        )

        mock_registry = _make_mock_registry()
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.3),
            ("acme/api-server", 0.2),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.target_repos == ["acme/web-app"]
        assert result.repo_resolution_methods == {"acme/web-app": "fallback"}

    @pytest.mark.asyncio
    async def test_empty_registry_raises(self):
        """When no repos found for tenant, raise ValueError."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-empty",
            tenant_id="empty-org",
            classification=TicketClassification.BUG,
        )

        mock_registry = _make_mock_registry(repos=[])

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry

            with pytest.raises(ValueError, match="No repos configured"):
                await stage.execute(ctx)

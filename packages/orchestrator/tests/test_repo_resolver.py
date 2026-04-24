import pytest
from unittest.mock import patch, MagicMock, AsyncMock

from src.pipeline.types import PipelineContext, TicketClassification
from src.stages.repo_resolver import RepoResolverStage, CONFIDENCE_THRESHOLD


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


GENERIC_UI_REPOS = [
    {
        "name": "acme/zeroish-landing-page",
        "description": "A marketing website for Zeroish that features waitlist registration and contact forms.",
        "default_branch": "main",
        "profile": {
            "purpose": "A marketing website for Zeroish.",
            "common_issue_types": ["Form data not persisted"],
        },
        "lint_command": "npm run lint",
        "test_command": None,
    },
    {
        "name": "acme/mock-visa-interview",
        "description": "A full-stack mock interview coach web application.",
        "default_branch": "main",
        "profile": {
            "purpose": "A mock interview product.",
            "common_issue_types": ["Speech transcription latency"],
        },
        "lint_command": "npm run lint",
        "test_command": None,
    },
]


class TestRepoResolverStage:
    @pytest.mark.asyncio
    async def test_always_runs(self):
        stage = RepoResolverStage()
        for classification in TicketClassification:
            ctx = PipelineContext(classification=classification)
            assert await stage.should_run(ctx) is True

    @pytest.mark.asyncio
    async def test_single_repo_high_confidence(self):
        """Single repo with high LLM confidence should be accepted."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-123",
            tenant_id="acme",
            classification=TicketClassification.BUG,
            tags=["web-app"],
        )

        mock_registry = _make_mock_registry(repos=[SAMPLE_REPOS[0]])
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.9),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.target_repos == ["acme/web-app"]
        assert result.repo_resolution_methods == {"acme/web-app": "llm"}
        # LLM should have been called even for single repo
        mock_registry.llm_resolve_multi.assert_called_once()
        assert result.repo_registry is mock_registry
        assert result.needs_input is False

    @pytest.mark.asyncio
    async def test_single_repo_low_confidence_needs_input(self):
        """Single repo with low LLM confidence should trigger needs_input."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-124",
            tenant_id="acme",
            classification=TicketClassification.BUG,
            tags=["random"],
        )

        mock_registry = _make_mock_registry(repos=[SAMPLE_REPOS[0]])
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.4),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.needs_input is True
        assert "acme/web-app" in result.pending_question
        assert result.target_repos == []

    @pytest.mark.asyncio
    async def test_generic_ticket_needs_input_when_high_confidence_has_no_repo_evidence(self):
        """High confidence alone should not auto-route a generic ticket across many repos."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-generic-ui",
            tenant_id="acme",
            classification=TicketClassification.UNKNOWN,
            title="How does the mobile CTA behave?",
            description="Answer from the codebase and explain what happens on small screens.",
        )

        mock_registry = _make_mock_registry()
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.95),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.needs_input is True
        assert "which repo" in result.pending_question.lower()
        assert result.target_repos == []

    @pytest.mark.asyncio
    async def test_explicit_repo_mention_bypasses_generic_repo_evidence_guard(self):
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-explicit-ui",
            tenant_id="acme",
            classification=TicketClassification.UNKNOWN,
            title="acme/web-app mobile CTA behavior",
            description="Please explain the current behavior.",
        )

        mock_registry = _make_mock_registry()
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.95),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.needs_input is False
        assert result.target_repos == ["acme/web-app"]

    @pytest.mark.asyncio
    async def test_generic_ticket_ignores_false_overlap_from_common_issue_stopwords(self):
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-generic-stopwords",
            tenant_id="acme",
            classification=TicketClassification.UNKNOWN,
            title="Phase1 generic repo-routing check",
            description="How does the mobile CTA behave on small screens? Please answer from the codebase and do not open a PR unless a code change is actually needed.",
        )

        mock_registry = _make_mock_registry(repos=GENERIC_UI_REPOS)
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/zeroish-landing-page", 0.8),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.needs_input is True
        assert result.target_repos == []

    @pytest.mark.asyncio
    async def test_llm_resolution_multi(self):
        """Multiple repos with confidence >= threshold should all be accepted."""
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
            ("acme/api-server", 0.75),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.target_repos == ["acme/web-app", "acme/api-server"]
        assert result.repo_resolution_methods == {
            "acme/web-app": "llm",
            "acme/api-server": "llm",
        }
        assert result.needs_input is False

    @pytest.mark.asyncio
    async def test_llm_filters_low_confidence(self):
        """Repos below threshold should be filtered out."""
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
        assert result.needs_input is False

    @pytest.mark.asyncio
    async def test_needs_input_when_all_low_confidence(self):
        """When all repos have low confidence, set needs_input instead of fallback."""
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

        assert result.needs_input is True
        assert "acme/web-app" in result.pending_question
        assert "acme/api-server" in result.pending_question
        assert result.target_repos == []

    @pytest.mark.asyncio
    async def test_user_hint_passed_to_llm(self):
        """When repo_selection_hint is set, it's forwarded to the LLM call."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-hint",
            tenant_id="acme",
            classification=TicketClassification.BUG,
            repo_selection_hint="use the web app",
        )

        mock_registry = _make_mock_registry()
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.95),
            ("acme/api-server", 0.1),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        # Verify hint was passed to LLM
        call_args = mock_registry.llm_resolve_multi.call_args
        assert call_args.kwargs.get("user_hint") == "use the web app"

        assert result.target_repos == ["acme/web-app"]
        assert result.needs_input is False

    @pytest.mark.asyncio
    async def test_user_hint_skips_follow_up_repo_clarification(self):
        """A direct repo-selection reply should not trigger the same clarification again."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-hint-clarified",
            tenant_id="acme",
            classification=TicketClassification.BUG,
            title="hi",
            description="can you help?",
            repo_selection_hint="use acme/web-app only",
        )

        mock_registry = _make_mock_registry()
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.95),
            ("acme/api-server", 0.2),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        assert result.needs_input is False
        assert result.target_repos == ["acme/web-app"]

    @pytest.mark.asyncio
    async def test_user_hint_still_validates_confidence(self):
        """Even with a user hint, low confidence still triggers needs_input."""
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-hint-low",
            tenant_id="acme",
            classification=TicketClassification.BUG,
            repo_selection_hint="maybe the api?",
        )

        mock_registry = _make_mock_registry()
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.4),
            ("acme/api-server", 0.5),
        ]

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry:
            MockRegistry.return_value = mock_registry
            result = await stage.execute(ctx)

        # Still below threshold even with hint
        assert result.needs_input is True
        assert result.target_repos == []

    @pytest.mark.asyncio
    async def test_uses_codex_api_key_when_openai_credentials_are_missing(self):
        stage = RepoResolverStage()
        ctx = PipelineContext(
            ticket_id="test-codex-fallback",
            tenant_id="acme",
            classification=TicketClassification.BUG,
        )

        mock_registry = _make_mock_registry()
        mock_registry.llm_resolve_multi.return_value = [
            ("acme/web-app", 0.95),
        ]

        mock_db_session = AsyncMock()
        mock_session_ctx = AsyncMock()
        mock_session_ctx.__aenter__.return_value = mock_db_session
        mock_session_ctx.__aexit__.return_value = False

        with patch("src.stages.repo_resolver.RepoRegistry") as MockRegistry, \
             patch("src.db.session.async_session_factory", return_value=mock_session_ctx), \
             patch(
                 "src.services.credential_reader.CredentialReader.get_credentials",
                 new_callable=AsyncMock,
             ) as mock_get_credentials:
            MockRegistry.return_value = mock_registry
            mock_get_credentials.side_effect = [
                None,
                {"apiKey": "sk-codex-tenant"},
            ]

            result = await stage.execute(ctx)

        assert result.target_repos == ["acme/web-app"]
        assert mock_registry.llm_resolve_multi.call_args.kwargs["openai_api_key"] == "sk-codex-tenant"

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

    @pytest.mark.asyncio
    async def test_confidence_threshold_is_0_7(self):
        """Verify the confidence threshold is 0.7."""
        assert CONFIDENCE_THRESHOLD == 0.7

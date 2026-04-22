from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from src.environments.local_backend import LocalEnvironment
from src.environments.types import EnvironmentBackend, EnvironmentConfig
from src.pipeline.types import PipelineContext
from src.stages.environment_setup import EnvironmentSetupStage


class RecordingLocalEnvironment(LocalEnvironment):
    def __init__(self) -> None:
      super().__init__()
      self.setup_calls: list[dict] = []

    async def setup_workspace(
        self,
        repos: list[tuple[str, str]],
        git_user_name: str = "ticket-to-pr[bot]",
        git_user_email: str = "ticket-to-pr[bot]@users.noreply.github.com",
        git_token: str = "",
        env_vars: dict[str, str] | None = None,
    ) -> None:
        self.setup_calls.append({
            "repos": repos,
            "git_user_name": git_user_name,
            "git_user_email": git_user_email,
            "git_token": git_token,
            "env_vars": env_vars,
        })


class FakeSessionContext:
    def __init__(self, session):
        self._session = session

    async def __aenter__(self):
        return self._session

    async def __aexit__(self, exc_type, exc, tb):
        return False


def make_async_session_factory(*sessions):
    queue = list(sessions)

    def factory():
        if not queue:
            raise AssertionError("No fake session left for async_session_factory")
        return FakeSessionContext(queue.pop(0))

    return factory


@pytest.mark.asyncio
async def test_resolve_environment_config_prefers_default_tenant_config(monkeypatch):
    session = AsyncMock()
    session.execute = AsyncMock(
        return_value=SimpleNamespace(
            scalar_one_or_none=lambda: SimpleNamespace(
                backend="ssh",
                config={"host": "builder.internal", "workspace_base": "/srv/workspaces"},
                name="SSH Builder",
            )
        )
    )
    monkeypatch.setattr(
        "src.stages.environment_setup.async_session_factory",
        make_async_session_factory(session),
    )

    stage = EnvironmentSetupStage()
    config = await stage._resolve_environment_config("tenant-1")

    assert config == EnvironmentConfig(
        backend=EnvironmentBackend.SSH,
        config={"host": "builder.internal", "workspace_base": "/srv/workspaces"},
        tenant_id="tenant-1",
        name="SSH Builder",
    )


@pytest.mark.asyncio
async def test_environment_setup_stage_provisions_environment_and_creates_session(
    monkeypatch: pytest.MonkeyPatch,
):
    tenant_session = AsyncMock()
    tenant_session.execute = AsyncMock(
        return_value=SimpleNamespace(
            scalar_one_or_none=lambda: SimpleNamespace(
                tenant_id="tenant-1",
                github_installation_id=123,
            )
        )
    )
    stage_session = AsyncMock()
    stage_session.commit = AsyncMock()
    monkeypatch.setattr(
        "src.stages.environment_setup.async_session_factory",
        make_async_session_factory(tenant_session, stage_session),
    )

    environment = RecordingLocalEnvironment()
    monkeypatch.setattr("src.stages.environment_setup.get_environment", lambda config: environment)
    monkeypatch.setattr(
        EnvironmentSetupStage,
        "_resolve_environment_config",
        AsyncMock(
            return_value=EnvironmentConfig(
                backend=EnvironmentBackend.LOCAL,
                config={},
                tenant_id="tenant-1",
                name="Local Dev",
            )
        ),
    )
    monkeypatch.setattr(
        "src.stages.environment_setup.CredentialReader.get_credentials",
        AsyncMock(return_value={"appId": "123", "privateKey": "key"}),
    )
    monkeypatch.setattr(
        "src.stages.environment_setup.get_installation_token",
        AsyncMock(return_value="gh-token"),
    )

    fake_session_manager = SimpleNamespace(
        create=AsyncMock(return_value="session-1"),
        update_status=AsyncMock(),
    )
    monkeypatch.setattr("src.stages.environment_setup.SessionManager", lambda: fake_session_manager)

    ctx = PipelineContext(
        ticket_id="ticket-1",
        tenant_id="tenant-1",
        target_repos=["acme/api"],
    )
    ctx.repo_registry = SimpleNamespace(
        get_repo_config=lambda repo_name: {"default_branch": "main"} if repo_name == "acme/api" else None,
    )

    stage = EnvironmentSetupStage()
    result = await stage.execute(ctx)

    assert result.session_id == "session-1"
    assert result.environment_config == EnvironmentConfig(
        backend=EnvironmentBackend.LOCAL,
        config={},
        tenant_id="tenant-1",
        name="Local Dev",
    )
    assert result.environment_info.metadata["backend"] == "local"
    assert result.environment_info.working_dir
    assert result.sandbox_session is environment
    assert environment.setup_calls == [
        {
            "repos": [("https://x-access-token:gh-token@github.com/acme/api.git", "main")],
            "git_user_name": "ticket-to-pr[bot]",
            "git_user_email": "ticket-to-pr[bot]@users.noreply.github.com",
            "git_token": "gh-token",
            "env_vars": None,
        }
    ]
    fake_session_manager.create.assert_awaited_once()
    fake_session_manager.update_status.assert_awaited_once_with(stage_session, "session-1", "setup")

    await environment.cleanup()

from __future__ import annotations

import asyncio
import base64
import os

from sqlalchemy import select

from src.config import settings
from src.db.models import Tenant
from src.db.session import async_session_factory
from src.environments.factory import get_environment
from src.environments.types import EnvironmentBackend, EnvironmentConfig
from src.pipeline.types import PipelineContext, PipelineStage
from src.repo_registry.registry import RepoRegistry
from src.services.credential_reader import CredentialReader
from src.services.github_auth import get_installation_token
from src.sessions.manager import SessionManager
from src.shared.logger import logger


class EnvironmentSetupStage(PipelineStage):
    """Provisions a DevEnvironment, clones repos, and creates an agent session."""

    @property
    def name(self) -> str:
        return "environment_setup"

    async def should_run(self, ctx: PipelineContext) -> bool:
        return True

    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(stage="environment_setup", ticket_id=ctx.ticket_id)

        # Reuse registry from repo_resolver if available
        registry = ctx.repo_registry
        if registry is None:
            registry = RepoRegistry(tenant_id=ctx.tenant_id)
            await registry.load()
            ctx.repo_registry = registry

        # Resolve environment config for tenant
        env_config = await self._resolve_environment_config(ctx.tenant_id)
        ctx.environment_config = env_config

        # Get GitHub auth token
        auth_token = ""
        async with async_session_factory() as session:
            result = await session.execute(
                select(Tenant).where(Tenant.tenant_id == ctx.tenant_id)
            )
            tenant = result.scalar_one_or_none()
            if tenant and tenant.github_installation_id:
                # Load GitHub App credentials from integration_configs (DB)
                github_creds = await CredentialReader.get_credentials(
                    "github", ctx.tenant_id, session
                )
                app_id = github_creds.get("appId") if github_creds else None
                private_key = github_creds.get("privateKey") if github_creds else None
                auth_token = await get_installation_token(
                    tenant.github_installation_id,
                    app_id=app_id,
                    private_key=private_key,
                )

        # Build repo clone list
        repos_to_clone: list[tuple[str, str]] = []
        for repo_name in ctx.target_repos:
            repo_config = registry.get_repo_config(repo_name) or {}
            default_branch = repo_config.get("default_branch", "main")

            repo_url = f"https://github.com/{repo_name}.git"

            # For follow-ups, clone existing PR branch if it still exists
            branch = default_branch
            if (
                ctx.is_follow_up
                and ctx.previous_branch_name
                and ctx.previous_target_repo
                and repo_name in ctx.previous_target_repo.split(",")
            ):
                try:
                    git_env = None
                    if auth_token:
                        basic_auth = base64.b64encode(
                            f"x-access-token:{auth_token}".encode("utf-8")
                        ).decode("ascii")
                        git_env = {
                            **os.environ,
                            "GIT_CONFIG_COUNT": "1",
                            "GIT_CONFIG_KEY_0": "http.extraHeader",
                            "GIT_CONFIG_VALUE_0": f"AUTHORIZATION: basic {basic_auth}",
                        }
                    check = await asyncio.create_subprocess_exec(
                        "git", "ls-remote", "--heads", repo_url, ctx.previous_branch_name,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                        env=git_env,
                    )
                    stdout, _ = await check.communicate()
                    if stdout.strip():
                        branch = ctx.previous_branch_name
                        log.info("Using existing PR branch for follow-up", repo=repo_name, branch=branch)
                    else:
                        log.info("PR branch no longer exists, falling back to default", repo=repo_name)
                        ctx.is_follow_up = False
                except Exception as e:
                    log.warning("Failed to check branch existence", repo=repo_name, error=str(e))
                    ctx.is_follow_up = False

            repos_to_clone.append((repo_url, branch))

        # Provision environment
        environment = get_environment(env_config)
        info = await environment.provision(env_config)
        ctx.dev_environment = environment
        ctx.environment_info = info

        log.info("Environment provisioned", environment_id=info.environment_id, backend=env_config.backend.value)

        # Setup workspace (clone repos, configure git)
        await environment.setup_workspace(
            repos=repos_to_clone,
            git_token=auth_token,
        )

        # Also set sandbox_session for backward compat with context_assembly reading
        ctx.sandbox_session = environment

        # Create agent session record
        session_mgr = SessionManager()
        async with async_session_factory() as db_session:
            session_id = await session_mgr.create(
                session=db_session,
                ticket_id=ctx.ticket_id,
                tenant_id=ctx.tenant_id,
                environment_config_id=env_config.config_id or None,
                environment_id=info.environment_id,
                timeout_seconds=ctx.timeout_seconds or settings.agent_timeout_seconds,
            )
            await session_mgr.update_status(db_session, session_id, "setup")
            await db_session.commit()

        ctx.session_id = session_id

        log.info(
            "Workspace setup complete",
            session_id=session_id,
            repos=ctx.target_repos,
        )

        return ctx

    async def _resolve_environment_config(self, tenant_id: str) -> EnvironmentConfig:
        """Resolve environment config from DB or fall back to defaults."""
        try:
            async with async_session_factory() as session:
                db_config = await CredentialReader.get_default_environment_config(
                    tenant_id,
                    session,
                )

                if db_config:
                    return EnvironmentConfig(
                        backend=EnvironmentBackend(db_config["backend"]),
                        config=db_config["config"] or {},
                        tenant_id=tenant_id,
                        name=db_config["name"],
                        config_id=db_config["id"],
                    )
        except Exception as e:
            logger.warning("Failed to load environment config from DB", error=str(e))

        # Fall back to default from settings
        return EnvironmentConfig(
            backend=EnvironmentBackend(settings.default_environment_backend),
            config={},
            tenant_id=tenant_id,
            name="default",
        )

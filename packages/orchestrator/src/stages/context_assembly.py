from __future__ import annotations

import asyncio

from src.pipeline.types import PipelineContext, PipelineStage
from src.sandbox.factory import get_sandbox_provider
from src.repo_registry.registry import RepoRegistry
from src.services.github_auth import get_installation_token
from src.db.models import Tenant
from src.db.session import async_session_factory
from src.shared.logger import logger

from sqlalchemy import select


class ContextAssemblyStage(PipelineStage):
    @property
    def name(self) -> str:
        return "context_assembly"

    async def should_run(self, ctx: PipelineContext) -> bool:
        return True

    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(stage="context_assembly", ticket_id=ctx.ticket_id)

        # Reuse registry from repo_resolver stage if available
        registry = ctx.repo_registry
        if registry is None:
            registry = RepoRegistry(tenant_id=ctx.tenant_id)
            await registry.load()
            ctx.repo_registry = registry

        provider = get_sandbox_provider()

        # Get installation token for authenticated cloning (private repos)
        auth_token = None
        async with async_session_factory() as session:
            result = await session.execute(
                select(Tenant).where(Tenant.tenant_id == ctx.tenant_id)
            )
            tenant = result.scalar_one_or_none()
            if tenant and tenant.github_installation_id:
                auth_token = await get_installation_token(tenant.github_installation_id)

        # Build list of (repo_url, branch) for all target repos
        repos_to_clone: list[tuple[str, str]] = []
        for repo_name in ctx.target_repos:
            repo_config = registry.get_repo_config(repo_name) or {}
            default_branch = repo_config.get("default_branch", "main")

            if auth_token:
                repo_url = f"https://x-access-token:{auth_token}@github.com/{repo_name}.git"
            else:
                repo_url = f"https://github.com/{repo_name}.git"

            # For follow-ups, clone the existing PR branch if it still exists
            branch = default_branch
            if (
                ctx.is_follow_up
                and ctx.previous_branch_name
                and ctx.previous_target_repo
                and repo_name in ctx.previous_target_repo.split(",")
            ):
                # Verify the branch still exists on the remote
                try:
                    check = await asyncio.create_subprocess_exec(
                        "git", "ls-remote", "--heads", repo_url, ctx.previous_branch_name,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                    )
                    stdout, _ = await check.communicate()
                    if stdout.strip():
                        branch = ctx.previous_branch_name
                        log.info(
                            "Using existing PR branch for follow-up",
                            repo=repo_name,
                            branch=branch,
                        )
                    else:
                        # Branch deleted (PR merged/closed) — fall back to default
                        log.info(
                            "PR branch no longer exists, falling back to default branch",
                            repo=repo_name,
                            branch=default_branch,
                        )
                        ctx.is_follow_up = False
                except Exception as e:
                    log.warn(
                        "Failed to check branch existence, falling back to default",
                        repo=repo_name,
                        error=str(e),
                    )
                    ctx.is_follow_up = False

            repos_to_clone.append((repo_url, branch))

        log.info("Cloning repos into workspace", repos=ctx.target_repos)
        session = await provider.create_workspace(repos_to_clone)
        ctx.sandbox_session = session

        # Read context files from each repo subdirectory
        context_parts = []
        all_files: list[str] = []

        for repo_name in ctx.target_repos:
            subdir = repo_name.replace("/", "--")
            context_parts.append(f"# Repository: {repo_name} ({subdir}/)")

            for filename in ["README.md", "CLAUDE.md", "CONTRIBUTING.md"]:
                try:
                    content = await session.read_file(f"{subdir}/{filename}")
                    context_parts.append(f"## {filename}\n{content[:2000]}")
                except FileNotFoundError:
                    pass
                except Exception as e:
                    log.debug("Could not read context file", repo=repo_name, file=filename, error=str(e))

            # Get repo file structure
            result = await session.run_command(
                f"find {subdir} -type f -not -path '*/.git/*' | head -100"
            )
            if result.exit_code == 0:
                context_parts.append(f"## File structure\n{result.stdout}")
                all_files.extend(result.stdout.strip().split("\n"))

        ctx.assembled_context = "\n\n".join(context_parts)
        ctx.relevant_files = [f for f in all_files if f]

        log.info(
            "Context assembled",
            context_length=len(ctx.assembled_context),
            file_count=len(ctx.relevant_files),
            repo_count=len(ctx.target_repos),
        )

        return ctx

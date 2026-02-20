from __future__ import annotations

from src.pipeline.types import PipelineContext, PipelineStage
from src.repo_registry.registry import RepoRegistry
from src.shared.logger import logger


class RepoResolverStage(PipelineStage):
    @property
    def name(self) -> str:
        return "repo_resolver"

    async def should_run(self, ctx: PipelineContext) -> bool:
        return True

    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(stage="repo_resolver", ticket_id=ctx.ticket_id)

        registry = RepoRegistry(tenant_id=ctx.tenant_id)
        await registry.load()

        if not registry.repos:
            log.error("No repos found for tenant")
            raise ValueError(f"No repos configured for tenant '{ctx.tenant_id}'")

        # Store registry on context for downstream stages to reuse
        ctx.repo_registry = registry

        # Fast path: single repo — auto-select, skip LLM call
        if len(registry.repos) == 1:
            repo_name = registry.repos[0]["name"]
            ctx.target_repos = [repo_name]
            ctx.repo_resolution_methods = {repo_name: "single"}
            log.info("Single repo auto-selected", repo=repo_name)
            return ctx

        # Build ticket data for LLM resolution
        ticket_data = {
            "title": ctx.title,
            "description": ctx.description,
            "tags": ctx.tags,
            "replyMetadata": ctx.reply_metadata,
        }

        # LLM resolution with rich profile context
        ranked = await registry.llm_resolve_multi(ticket_data, registry.repos)
        accepted = [(name, conf) for name, conf in ranked if conf >= 0.6]

        if accepted:
            ctx.target_repos = [name for name, _ in accepted]
            ctx.repo_resolution_methods = {name: "llm" for name, _ in accepted}
            log.info(
                "Repos resolved by LLM",
                repos=ctx.target_repos,
                confidences={name: conf for name, conf in accepted},
            )
        else:
            # Fallback: first repo in list
            fallback = registry.repos[0]["name"]
            ctx.target_repos = [fallback]
            ctx.repo_resolution_methods = {fallback: "fallback"}
            log.info(
                "Using fallback repo (LLM confidence too low)",
                repo=fallback,
                llm_results=ranked,
            )

        return ctx

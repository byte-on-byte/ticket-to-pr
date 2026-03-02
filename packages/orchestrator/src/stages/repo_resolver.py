from __future__ import annotations

from src.config import settings
from src.pipeline.types import PipelineContext, PipelineStage
from src.repo_registry.registry import RepoRegistry
from src.shared.logger import logger

CONFIDENCE_THRESHOLD = 0.7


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

        # Resolve OpenAI key from DB, falling back to env var
        openai_api_key = ""
        if ctx.tenant_id and settings.encryption_key:
            try:
                from src.db.session import async_session_factory
                from src.services.credential_reader import CredentialReader

                async with async_session_factory() as db_session:
                    creds = await CredentialReader.get_credentials("openai", ctx.tenant_id, db_session)
                    if creds and creds.get("apiKey"):
                        openai_api_key = creds["apiKey"]
            except Exception as e:
                log.warning("Failed to resolve OpenAI key from DB, using env var fallback", error=str(e))

        # Build ticket data for LLM resolution
        ticket_data = {
            "title": ctx.title,
            "description": ctx.description,
            "tags": ctx.tags,
            "replyMetadata": ctx.reply_metadata,
        }

        # LLM resolution — always run, even for single repo.
        # Pass user hint if they previously replied to a repo selection question.
        ranked = await registry.llm_resolve_multi(
            ticket_data, registry.repos, user_hint=ctx.repo_selection_hint,
            openai_api_key=openai_api_key,
        )
        accepted = [(name, conf) for name, conf in ranked if conf >= CONFIDENCE_THRESHOLD]

        if accepted:
            ctx.target_repos = [name for name, _ in accepted]
            ctx.repo_resolution_methods = {name: "llm" for name, _ in accepted}
            log.info(
                "Repos resolved by LLM",
                repos=ctx.target_repos,
                confidences={name: conf for name, conf in accepted},
                had_user_hint=bool(ctx.repo_selection_hint),
            )
        else:
            # All repos below threshold — ask the user
            repo_lines = "\n".join(
                f"- {name} ({conf:.0%} confidence)"
                for name, conf in ranked
            )
            repo_names = ", ".join(name for name, _ in ranked)

            ctx.needs_input = True
            ctx.pending_question = (
                f"I'm not confident which repo to target for this ticket. "
                f"Here's what I found:\n\n{repo_lines}\n\n"
                f"Which repo(s) should I work on? ({repo_names})"
            )
            log.info(
                "All repos below confidence threshold, requesting user input",
                threshold=CONFIDENCE_THRESHOLD,
                llm_results=ranked,
                had_user_hint=bool(ctx.repo_selection_hint),
            )

        return ctx

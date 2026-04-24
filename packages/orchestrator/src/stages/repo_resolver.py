from __future__ import annotations

import re

from src.pipeline.types import PipelineContext, PipelineStage
from src.repo_registry.registry import RepoRegistry
from src.shared.logger import logger

CONFIDENCE_THRESHOLD = 0.7
_TOKEN_RE = re.compile(r"[a-z0-9]+")
_STOPWORDS = {
    "a", "actually", "an", "and", "answer", "app", "behavior", "change", "check",
    "code", "codebase", "current", "describe", "does", "explain", "for", "from",
    "generic", "how", "in", "is", "it", "mobile", "needed", "not", "of", "on",
    "open", "or", "phase1", "please", "question", "repo", "routing", "screen",
    "screens", "small", "that", "the", "this", "to", "unless", "what", "which",
    "why", "without",
}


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

        # Resolve an OpenAI-compatible key from DB, falling back to env vars.
        # In phase 1, tenants commonly configure only the Codex integration, so
        # repo resolution should be able to reuse that key.
        openai_api_key = ""
        if ctx.tenant_id:
            try:
                from src.db.session import async_session_factory
                from src.services.credential_reader import CredentialReader

                async with async_session_factory() as db_session:
                    openai_api_key = await CredentialReader.get_openai_compatible_api_key(
                        ctx.tenant_id,
                        db_session,
                    )
            except Exception as e:
                log.warning(
                    "Failed to resolve LLM API key from DB, using env var fallback",
                    error=str(e),
                )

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
            if self._should_request_repo_clarification(ctx, registry, accepted):
                ctx.needs_input = True
                repo_lines = "\n".join(
                    f"- {name} ({conf:.0%} confidence)"
                    for name, conf in ranked
                )
                repo_names = ", ".join(name for name, _ in ranked)
                ctx.pending_question = (
                    "I found plausible repos, but the ticket text doesn’t contain enough repo-specific "
                    f"evidence for me to trust the routing yet.\n\n{repo_lines}\n\n"
                    f"Which repo(s) should I inspect? ({repo_names})"
                )
                log.info(
                    "High-confidence repo match lacked enough repo-specific evidence; requesting user input",
                    accepted=accepted,
                )
                return ctx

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
                f"I'm not confident which repo(s) I should inspect for this ticket. "
                f"Here's what I found:\n\n{repo_lines}\n\n"
                f"Which repo(s) should I inspect? ({repo_names})"
            )
            log.info(
                "All repos below confidence threshold, requesting user input",
                threshold=CONFIDENCE_THRESHOLD,
                llm_results=ranked,
                had_user_hint=bool(ctx.repo_selection_hint),
            )

        return ctx

    def _should_request_repo_clarification(
        self,
        ctx: PipelineContext,
        registry: RepoRegistry,
        accepted: list[tuple[str, float]],
    ) -> bool:
        if ctx.repo_selection_hint:
            return False

        if len(registry.repos) <= 1:
            return False

        ticket_text = "\n".join(
            part for part in (ctx.title, ctx.description) if part
        )
        ticket_tokens = _normalize_tokens(ticket_text)
        if not ticket_tokens:
            return False

        if any(_has_explicit_repo_signal(ticket_text, repo_name) for repo_name, _ in accepted):
            return False

        for repo_name, _confidence in accepted:
            repo_config = registry.get_repo_config(repo_name) or {}
            if _repo_token_overlap(ticket_tokens, repo_config) > 0:
                return False

        return True


def _normalize_tokens(text: str) -> set[str]:
    return {
        token
        for token in _TOKEN_RE.findall(text.lower())
        if len(token) >= 3 and token not in _STOPWORDS
    }


def _has_explicit_repo_signal(ticket_text: str, repo_name: str) -> bool:
    haystack = ticket_text.lower()
    full_name = repo_name.lower()
    slug = full_name.split("/")[-1]
    normalized_slug = slug.replace("-", " ").replace("_", " ")
    return (
        full_name in haystack
        or slug in haystack
        or normalized_slug in haystack
    )


def _repo_token_overlap(ticket_tokens: set[str], repo_config: dict) -> int:
    profile = repo_config.get("profile") or {}
    repo_text_parts: list[str] = [
        str(repo_config.get("name") or ""),
        str(repo_config.get("description") or ""),
        str(profile.get("purpose") or ""),
        " ".join(str(value) for value in profile.get("tech_stack", []) or []),
        " ".join(str(value) for value in profile.get("common_issue_types", []) or []),
    ]
    key_dirs = profile.get("key_directories") or {}
    if isinstance(key_dirs, dict):
        repo_text_parts.extend(
            f"{name} {description}"
            for name, description in key_dirs.items()
        )
    repo_tokens = _normalize_tokens("\n".join(repo_text_parts))
    return len(ticket_tokens & repo_tokens)

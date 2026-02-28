from __future__ import annotations

from src.config import settings
from src.pipeline.types import PipelineContext, PipelineStage
from src.shared.logger import logger


class ContextAssemblyStage(PipelineStage):
    """Reads context files (README, CLAUDE.md, file structure) from cloned repos.

    Expects the environment to already be provisioned and repos cloned
    (by EnvironmentSetupStage). Uses ctx.dev_environment for file operations.
    Also loads tenant environment profiles and searches agent memory.
    """

    @property
    def name(self) -> str:
        return "context_assembly"

    async def should_run(self, ctx: PipelineContext) -> bool:
        return True

    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(stage="context_assembly", ticket_id=ctx.ticket_id)

        env = ctx.dev_environment
        if not env:
            raise RuntimeError("No dev environment available — environment_setup must run first")

        # Read context files from each repo subdirectory
        context_parts: list[str] = []
        all_files: list[str] = []

        for repo_name in ctx.target_repos:
            subdir = repo_name.replace("/", "--")
            context_parts.append(f"# Repository: {repo_name} ({subdir}/)")

            for filename in ["README.md", "CLAUDE.md", "CONTRIBUTING.md"]:
                try:
                    content = await env.read_file(f"{subdir}/{filename}")
                    context_parts.append(f"## {filename}\n{content[:2000]}")
                except FileNotFoundError:
                    pass
                except Exception as e:
                    log.debug("Could not read context file", repo=repo_name, file=filename, error=str(e))

            # Get repo file structure
            result = await env.run_command(
                f"find {subdir} -type f -not -path '*/.git/*' | head -100"
            )
            if result.exit_code == 0:
                context_parts.append(f"## File structure\n{result.stdout}")
                all_files.extend(result.stdout.strip().split("\n"))

        ctx.assembled_context = "\n\n".join(context_parts)
        ctx.relevant_files = [f for f in all_files if f]

        # Load tenant environment profiles
        try:
            from src.db.session import async_session_factory
            from src.services.environment_profiles import load_environment_profiles

            async with async_session_factory() as db_session:
                ctx.tenant_environment_profiles = await load_environment_profiles(
                    ctx.tenant_id, db_session
                )
            if ctx.tenant_environment_profiles:
                log.info(
                    "Loaded environment profiles",
                    profile_keys=list(ctx.tenant_environment_profiles.keys()),
                )
        except Exception as e:
            log.warning("Failed to load environment profiles", error=str(e))

        # Search agent memory for relevant past resolutions
        if settings.enable_agent_memory and ctx.target_repos:
            try:
                from src.db.session import async_session_factory
                from src.services.agent_memory import search_memories

                # Extract keywords from title + description
                query_keywords = _extract_keywords(ctx.title, ctx.description)

                async with async_session_factory() as db_session:
                    for repo in ctx.target_repos:
                        memories = await search_memories(
                            db_session,
                            tenant_id=ctx.tenant_id,
                            repo_full_name=repo,
                            query_keywords=query_keywords,
                            query_text=ctx.title,
                        )
                        ctx.relevant_memories.extend(memories)

                if ctx.relevant_memories:
                    log.info("Found relevant memories", count=len(ctx.relevant_memories))
            except Exception as e:
                log.warning("Failed to search agent memory", error=str(e))

        log.info(
            "Context assembled",
            context_length=len(ctx.assembled_context),
            file_count=len(ctx.relevant_files),
            repo_count=len(ctx.target_repos),
        )

        return ctx


def _extract_keywords(title: str, description: str) -> list[str]:
    """Extract simple keywords from ticket title and description."""
    import re

    text = f"{title} {description}".lower()
    # Split on non-alphanumeric, keep words 3+ chars
    words = re.findall(r"[a-z0-9]+", text)
    # Filter out very common words
    stopwords = {
        "the", "and", "for", "that", "this", "with", "from", "are", "was",
        "not", "but", "have", "has", "had", "been", "will", "can", "should",
        "our", "you", "your", "when", "what", "how", "why", "where", "who",
        "which", "there", "their", "than", "then", "also", "just", "about",
    }
    keywords = [w for w in words if len(w) >= 3 and w not in stopwords]
    # Deduplicate preserving order
    seen: set[str] = set()
    unique: list[str] = []
    for kw in keywords:
        if kw not in seen:
            seen.add(kw)
            unique.append(kw)
    return unique[:20]

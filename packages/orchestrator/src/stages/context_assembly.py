from __future__ import annotations

from src.pipeline.types import PipelineContext, PipelineStage
from src.shared.logger import logger


class ContextAssemblyStage(PipelineStage):
    """Reads context files (README, CLAUDE.md, file structure) from cloned repos.

    Expects the environment to already be provisioned and repos cloned
    (by EnvironmentSetupStage). Uses ctx.dev_environment for file operations.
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

        log.info(
            "Context assembled",
            context_length=len(ctx.assembled_context),
            file_count=len(ctx.relevant_files),
            repo_count=len(ctx.target_repos),
        )

        return ctx

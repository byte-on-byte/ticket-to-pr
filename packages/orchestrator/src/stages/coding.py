from __future__ import annotations

import asyncio

from src.coding_agents.factory import get_coding_agent
from src.config import settings
from src.pipeline.types import PipelineContext, PipelineStage
from src.shared.logger import logger

CODING_PROMPT = """You are fixing a support ticket. Here is the context:

## Ticket
- Title: {title}
- Description: {description}
- Classification: {classification}

## Thread
{thread}

## Workspace
You have the following repos cloned as subdirectories:
{repo_layout}
Navigate to the relevant repo(s) to make changes.

## Repository Context
{assembled_context}
{config_advisory}
## Instructions
1. Understand the issue described in the ticket
2. Find the root cause in the codebase
3. Implement the fix or feature
4. Run any existing tests to verify your changes don't break anything
5. Provide a brief summary of what you changed and why

Focus on making minimal, targeted changes. Do not refactor unrelated code."""


def _global_fallback_credentials(backend_id: str) -> dict:
    """Map old global env var settings to credential dicts for backward compat."""
    if backend_id in ("codex",):
        creds = {}
        if settings.codex_api_key:
            creds["apiKey"] = settings.codex_api_key
        if settings.codex_model:
            creds["model"] = settings.codex_model
        return creds
    if backend_id in ("claude", "claude_code"):
        return {}  # Claude Code SDK reads ANTHROPIC_API_KEY from env
    if backend_id == "opencode":
        creds = {}
        if settings.opencode_model:
            creds["model"] = settings.opencode_model
        return creds
    return {}


class CodingStage(PipelineStage):
    @property
    def name(self) -> str:
        return "coding"

    async def should_run(self, ctx: PipelineContext) -> bool:
        return True

    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(stage="coding", ticket_id=ctx.ticket_id)

        session = ctx.sandbox_session
        if not session:
            raise RuntimeError("No sandbox session available — context_assembly must run first")

        # Build the prompt
        thread_text = "\n".join(
            f"[{m.get('author', 'unknown')}]: {m.get('body', '')}"
            for m in ctx.thread
        ) or "(no thread messages)"

        repo_layout = "\n".join(
            f"- {repo.replace('/', '--')}/ → {repo}"
            for repo in ctx.target_repos
        )

        config_advisory = ""
        if ctx.config_resolution:
            config_advisory = (
                "## Config Advisory (from triage)\n"
                f"The triage system suggests this may be a config issue: {ctx.config_resolution}\n"
                "Verify this against the actual code. If it's correct, make the appropriate config changes.\n"
                "If code changes are needed instead, implement them.\n\n"
            )

        prompt = CODING_PROMPT.format(
            title=ctx.title,
            description=ctx.description,
            classification=ctx.classification.value,
            thread=thread_text,
            repo_layout=repo_layout,
            assembled_context=ctx.assembled_context[:5000],
            config_advisory=config_advisory,
        )

        # Add follow-up context if this is a follow-up message
        if ctx.is_follow_up and ctx.previous_pr_url:
            prompt += (
                "\n\n## Follow-up Context\n"
                f"A PR already exists at {ctx.previous_pr_url}.\n"
                "The workspace already contains the previous changes from that PR.\n"
                "Make ONLY the additional changes requested in the latest thread message.\n"
                "Do NOT undo or revert previous changes.\n"
            )

        # If there was a previous validation error, include it
        if ctx.error and ctx.validation_attempts > 0:
            prompt += f"\n\n## Previous Attempt Failed\n{ctx.error}\nPlease fix the issues above."
            ctx.error = None  # Reset error for retry

        # Resolve per-tenant coding agent and credentials
        backend_id = settings.coding_agent
        credentials: dict = {}

        if ctx.tenant_id and settings.encryption_key:
            try:
                from src.db.session import async_session_factory
                from src.services.credential_reader import CredentialReader

                async with async_session_factory() as db_session:
                    backend_id = await CredentialReader.get_active_agent(ctx.tenant_id, db_session)
                    db_creds = await CredentialReader.get_credentials(backend_id, ctx.tenant_id, db_session)
                    if db_creds:
                        credentials = db_creds
            except Exception as e:
                log.warning("Per-tenant credential resolution failed, using global fallback", error=str(e))

        if not credentials:
            credentials = _global_fallback_credentials(backend_id)

        agent = get_coding_agent(backend_id, credentials)
        log.info("Running coding agent", backend=backend_id, cwd=session.working_dir)

        try:
            async with asyncio.timeout(settings.coding_timeout_seconds):
                result = await agent.run(prompt, session.working_dir)
        except asyncio.TimeoutError:
            log.warning("Coding agent timed out", timeout=settings.coding_timeout_seconds)
            raise RuntimeError(
                f"Coding agent timed out after {settings.coding_timeout_seconds}s"
            )
        except Exception as e:
            error_msg = str(e)
            if "Unknown message type" in error_msg:
                log.warning("SDK encountered unknown message type, continuing", error=error_msg)
            else:
                raise

        ctx.agent_log = result.output

        # Collect diffs and changed files per repo
        for repo_name in ctx.target_repos:
            subdir = repo_name.replace("/", "--")

            # Get diff for this repo
            diff_result = await session.run_command(f"git -C {subdir} diff HEAD")
            if diff_result.stdout.strip():
                ctx.diffs[repo_name] = diff_result.stdout

            # Get changed files for this repo
            status_result = await session.run_command(f"git -C {subdir} diff --name-status HEAD")
            if status_result.stdout.strip():
                files_changed = []
                for line in status_result.stdout.strip().split("\n"):
                    parts = line.split("\t", 1)
                    if len(parts) == 2:
                        status_code, file_path = parts
                        status_map = {"A": "added", "M": "modified", "D": "deleted"}
                        file_status = status_map.get(status_code, "modified")

                        content = ""
                        if file_status != "deleted":
                            try:
                                content = await session.read_file(f"{subdir}/{file_path}")
                            except Exception:
                                pass

                        files_changed.append({
                            "path": file_path,
                            "content": content,
                            "status": file_status,
                        })

                if files_changed:
                    ctx.files_changed[repo_name] = files_changed

        # Generate branch name (reuse existing for follow-ups)
        if ctx.is_follow_up and ctx.previous_branch_name:
            ctx.branch_name = ctx.previous_branch_name
        else:
            ctx.branch_name = f"ticket-to-pr/{ctx.ticket_id[:8]}"

        total_files = sum(len(files) for files in ctx.files_changed.values())
        log.info(
            "Coding complete",
            repos_with_changes=list(ctx.files_changed.keys()),
            total_files_changed=total_files,
            total_diff_length=sum(len(d) for d in ctx.diffs.values()),
        )

        return ctx

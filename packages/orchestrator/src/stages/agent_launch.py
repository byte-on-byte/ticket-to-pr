from __future__ import annotations

from src.config import settings
from src.pipeline.types import PipelineContext, PipelineStage
from src.shared.logger import logger
from src.workflows.control_plane import ensure_agent_run

AGENT_PROMPT = """You are an autonomous support engineer. A user has submitted a support ticket. Your job is to **investigate first, then decide what action to take**.

## Ticket
- Title: {title}
- Description: {description}

## Thread
{thread}

## Workspace
You have the following repos cloned as subdirectories:
{repo_layout}
Navigate to the relevant repo(s) to investigate.

## Repository Context
{assembled_context}
{follow_up_section}
{validation_retry_section}
{environment_profiles_section}
{memory_section}
{investigation_section}

## Your Process

**Step 1 — Understand the request.** Read the ticket carefully. What is the user actually asking for? Is it a question, a config problem, a bug report, or a feature request?

**Step 2 — Investigate the code.** Look at the relevant source files, configs, and documentation. Understand the current behavior before deciding what to do.

**Step 3 — Classify the issue.** Determine what kind of issue this is:
- `config_issue` — a configuration question or environment setup problem that doesn't require code changes
- `bug` — a defect in the code that needs fixing
- `feature` — a new capability or enhancement that needs implementing
- `unknown` — you can't determine the nature of the issue without more information from the user

Classification examples:
- Questions like "how does this behave?", "where is this configured in code?", or "why is the UI doing this?" are usually `unknown` plus the `answered` outcome.
- Questions about tokens, OAuth, webhooks, runtime profiles, environments, installations, permissions, or tenant setup are `config_issue`.

**Step 4 — Take the right action.** PR creation is NOT the default. Only create a PR when a code change is genuinely needed.

## Outcome Instructions

Based on your investigation, choose ONE of these outcomes:

### Configuration issue you can resolve directly:
Write your answer to `_result.json`:
```
echo '{{"outcome": "resolved", "response": "Your detailed answer here...", "classification": "config_issue"}}' > _result.json
```
Do NOT create a PR for config remediation.

### General question or behavior explanation you can answer directly:
Write your answer to `_result.json`:
```
echo '{{"outcome": "answered", "response": "Your explanation here...", "classification": "unknown"}}' > _result.json
```
Use `answered` when you investigated the code and can respond without requiring code changes. This includes product behavior questions, implementation explanations, and code walkthroughs.

### You need clarification from the user:
Write your question to `_result.json`:
```
echo '{{"outcome": "needs_input", "question": "Your specific question here...", "classification": "unknown"}}' > _result.json
```
Then STOP. Do not make any code changes.

### Bug fix or feature that requires code changes:
1. Make your changes in the relevant repo subdirectories
2. Run existing tests to verify your changes
3. For EACH repo you modified:
   - git checkout -b {branch_name}
   - git add -A && git commit -m "fix: {title_short}"
   - git push origin {branch_name}
   - gh pr create --draft --title "fix: {title_short}" --body "Resolves ticket {ticket_id_short}\\n\\nChanges:\\n- <summary of changes>"
4. Write the PR URL(s) to `_result.json`:
```
echo '{{"outcome": "pr_created", "prUrls": {{"owner/repo": "https://github.com/owner/repo/pull/N"}}, "classification": "bug"}}' > _result.json
```
Use `"classification": "bug"` or `"classification": "feature"` as appropriate.

### Unable to resolve:
If you investigated but cannot fix the issue:
```
echo '{{"outcome": "failed", "error": "Explanation of why...", "classification": "bug"}}' > _result.json
```

IMPORTANT: You MUST write `_result.json` before finishing. Always include the `classification` field. The system reads this file to determine what happened.

## Response Style For Direct Answers

When your outcome is `answered` or `resolved`, format the `response` field for a mostly non-technical reader:

- Start with a short plain-language summary for a non-technical reader.
- Use a markdown heading exactly titled `## Summary`.
- Keep the summary focused on what is happening, what the user should know, and what they should do next.
- Avoid code-level jargon, filenames, internal function names, and implementation details unless they genuinely help the user.
- If technical details are useful, add a second markdown heading exactly titled `## Technical Details (optional)`.
- If technical details are not helpful, omit the technical section.
- Prefer user-facing language like admin settings, reconnecting integrations, permissions, or environment setup over internal code-change language.

{capabilities_section}"""


def _global_fallback_credentials(backend_id: str) -> dict:
    """Legacy fallback — returns empty dict.

    All credentials are now resolved from the integration_configs DB table
    via CredentialReader. This function is kept as a no-op for backward
    compatibility with the call site in AgentLaunchStage.execute().
    """
    return {}


class AgentLaunchStage(PipelineStage):
    """Builds the multi-outcome agent prompt and resolves credentials.

    This stage does NOT execute the agent — it prepares everything
    so the agent worker can pick it up asynchronously.
    """

    @property
    def name(self) -> str:
        return "agent_launch"

    async def should_run(self, ctx: PipelineContext) -> bool:
        return True

    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(stage="agent_launch", ticket_id=ctx.ticket_id)

        # Build thread text
        thread_text = "\n".join(
            f"[{m.get('author', 'unknown')}]: {m.get('body', '')}"
            for m in ctx.thread
        ) or "(no thread messages)"

        # Build repo layout
        repo_layout = "\n".join(
            f"- {repo.replace('/', '--')}/ → {repo}"
            for repo in ctx.target_repos
        )

        # Follow-up context
        follow_up_section = ""
        if ctx.is_follow_up and ctx.previous_pr_url:
            follow_up_section = (
                "\n## Follow-up Context\n"
                f"A PR already exists at {ctx.previous_pr_url}.\n"
                "The workspace already contains the previous changes from that PR.\n"
                "Make ONLY the additional changes requested in the latest thread message.\n"
                "Do NOT undo or revert previous changes.\n"
            )

        # Validation retry
        validation_retry_section = ""
        if ctx.error and ctx.validation_attempts > 0:
            validation_retry_section = f"\n## Previous Attempt Failed\n{ctx.error}\nPlease fix the issues above."
            ctx.error = None  # Reset error for retry

        # Branch name
        if ctx.is_follow_up and ctx.previous_branch_name:
            branch_name = ctx.previous_branch_name
        else:
            branch_name = f"ticket-to-pr/{ctx.ticket_id[:8]}"
        ctx.branch_name = branch_name

        # Capabilities section
        capabilities_section = ""
        if ctx.environment_info:
            caps = ctx.environment_info.capabilities
            cap_lines = []
            if caps.has_browser:
                cap_lines.append("- Browser automation (Playwright/Chromium) is available")
            if caps.has_database_clients:
                cap_lines.append("- Database clients (psql, mysql, redis-cli) are available")
            if caps.has_kubernetes:
                cap_lines.append("- kubectl is available for Kubernetes operations")
            if caps.custom_tools:
                cap_lines.extend(f"- {tool}" for tool in caps.custom_tools)
            if cap_lines:
                capabilities_section = "## Environment Capabilities\n" + "\n".join(cap_lines)

        # Environment profiles section
        environment_profiles_section = ""
        if ctx.tenant_environment_profiles:
            from src.services.environment_profiles import render_environment_profiles_section
            environment_profiles_section = render_environment_profiles_section(
                ctx.tenant_environment_profiles
            )

        # Agent memory section
        memory_section = ""
        if ctx.relevant_memories:
            from src.services.agent_memory import render_memories_section
            memory_section = render_memories_section(ctx.relevant_memories)

        # Build the full prompt
        title_short = ctx.title[:80].replace('"', '\\"')
        ticket_id_short = ctx.ticket_id[:8]

        prompt = AGENT_PROMPT.format(
            title=ctx.title,
            description=ctx.description,
            thread=thread_text,
            repo_layout=repo_layout,
            assembled_context=ctx.assembled_context[:5000],
            follow_up_section=follow_up_section,
            validation_retry_section=validation_retry_section,
            environment_profiles_section=environment_profiles_section,
            memory_section=memory_section,
            investigation_section="",  # Filled by agent_worker after investigation runs
            branch_name=branch_name,
            title_short=title_short,
            ticket_id_short=ticket_id_short,
            capabilities_section=capabilities_section,
        )

        ctx.agent_prompt = prompt

        # Collect repo profiles for the agent's instruction files
        ctx.agent_repo_profiles = self._collect_repo_profiles(ctx)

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

                    # Auto-refresh OAuth tokens if expired
                    if credentials.get("authMethod") == "oauth":
                        try:
                            from src.services.token_refresher import refresh_oauth_tokens
                            credentials = await refresh_oauth_tokens(
                                backend_id, ctx.tenant_id, db_session,
                            )
                            await db_session.commit()
                        except Exception as e:
                            log.warning("OAuth token refresh failed, using existing tokens", error=str(e))
            except Exception as e:
                log.warning("Per-tenant credential resolution failed, using global fallback", error=str(e))

        if not credentials:
            credentials = _global_fallback_credentials(backend_id)

        ctx.agent_backend = backend_id
        ctx.agent_credentials = credentials
        ctx.timeout_seconds = settings.agent_timeout_seconds

        # Persist agent_backend to session record (wasn't known at session creation time)
        if ctx.session_id:
            try:
                from src.db.session import async_session_factory
                from src.sessions.manager import SessionManager
                session_mgr = SessionManager()
                async with async_session_factory() as db_session:
                    phase1_result = None
                    if (
                        settings.enable_phase1_runtime_v2
                        and backend_id == "codex"
                        and not ctx.run_id
                    ):
                        ctx.run_id = await ensure_agent_run(
                            db_session,
                            ticket_id=ctx.ticket_id,
                            tenant_id=ctx.tenant_id,
                            session_id=ctx.session_id,
                            target_repos=ctx.target_repos,
                        )
                        phase1_result = {
                            "phase1Runtime": True,
                            "runId": ctx.run_id,
                            "targetRepos": ctx.target_repos,
                            "branchName": ctx.branch_name,
                        }
                    await session_mgr.update_status(
                        db_session, ctx.session_id, "setup",
                        agent_backend=backend_id,
                        llm_model=credentials.get("model", ""),
                        prompt=prompt,
                        **({"result": phase1_result} if phase1_result is not None else {}),
                    )
                    await db_session.commit()
            except Exception as e:
                log.warning("Failed to update session agent_backend", error=str(e))

        log.info(
            "Agent launch prepared",
            backend=backend_id,
            branch_name=branch_name,
            prompt_length=len(prompt),
            repo_profiles_count=len(ctx.agent_repo_profiles),
        )

        return ctx

    @staticmethod
    def _collect_repo_profiles(ctx: PipelineContext) -> dict[str, dict]:
        """Extract repo profile data from the registry for instruction files."""
        profiles: dict[str, dict] = {}
        registry = ctx.repo_registry
        if not registry:
            return profiles

        for repo_name in ctx.target_repos:
            repo_config = registry.get_repo_config(repo_name)
            if repo_config and repo_config.get("profile"):
                profiles[repo_name] = repo_config["profile"]

        return profiles

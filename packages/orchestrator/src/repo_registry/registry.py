from __future__ import annotations

import json
from typing import Any

import openai
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.db.models import RepoProfile
from src.db.session import async_session_factory
from src.shared.logger import logger


class RepoRegistry:
    def __init__(self, tenant_id: str):
        self._tenant_id = tenant_id
        self._repos: list[dict[str, Any]] = []

    @property
    def repos(self) -> list[dict[str, Any]]:
        return self._repos

    async def load(self, session: AsyncSession | None = None) -> None:
        """Load active repo profiles for this tenant from the database."""
        async def _load(s: AsyncSession) -> None:
            result = await s.execute(
                select(RepoProfile).where(
                    RepoProfile.tenant_id == self._tenant_id,
                    RepoProfile.is_active.is_(True),
                    RepoProfile.is_selected.is_(True),
                )
            )
            profiles = result.scalars().all()

            self._repos = []
            for rp in profiles:
                profile_data = rp.profile or {}
                self._repos.append({
                    "name": rp.repo_full_name,
                    "description": rp.description or profile_data.get("purpose", ""),
                    "default_branch": rp.default_branch,
                    "profile": profile_data,
                    "lint_command": profile_data.get("lint_command"),
                    "test_command": profile_data.get("test_command"),
                    "build_command": profile_data.get("build_command"),
                })

        if session:
            await _load(session)
        else:
            async with async_session_factory() as s:
                await _load(s)

        logger.info(
            "Repo registry loaded",
            tenant_id=self._tenant_id,
            repo_count=len(self._repos),
        )

    def get_repo_config(self, repo_name: str) -> dict[str, Any] | None:
        for repo in self._repos:
            if repo["name"] == repo_name:
                return repo
        return None

    async def llm_resolve_multi(
        self,
        ticket_data: dict[str, Any],
        repo_list: list[dict[str, Any]],
        user_hint: str = "",
        openai_api_key: str = "",
    ) -> list[tuple[str, float]]:
        """Use LLM to resolve multiple relevant repos using rich profile context.

        If user_hint is provided (e.g. user replied "use the web app"), it's included
        as additional context so the LLM can interpret the user's intent.
        """
        effective_key = openai_api_key or settings.openai_api_key
        client = openai.OpenAI(api_key=effective_key)

        repo_descriptions = []
        for r in repo_list:
            profile = r.get("profile", {})
            parts = [f"- **{r['name']}**: {r.get('description', 'No description')}"]

            tech_stack = profile.get("tech_stack", [])
            if tech_stack:
                parts.append(f"  Tech stack: {', '.join(tech_stack)}")

            common_issues = profile.get("common_issue_types", [])
            if common_issues:
                parts.append(f"  Common issues: {', '.join(common_issues)}")

            key_dirs = profile.get("key_directories", {})
            if key_dirs:
                dir_list = ", ".join(f"{k} ({v})" for k, v in list(key_dirs.items())[:5])
                parts.append(f"  Key directories: {dir_list}")

            repo_descriptions.append("\n".join(parts))

        repos_text = "\n".join(repo_descriptions)

        user_hint_section = ""
        if user_hint:
            user_hint_section = (
                f"\n\nUser guidance (the user was asked which repo(s) to inspect and replied):\n"
                f'"{user_hint}"\n'
                f"Use this to strongly inform your selection. The user knows their codebase."
            )

        prompt = f"""Given this support ticket, which repositories are relevant to investigate, answer, configure, or change?
A ticket may involve multiple repos (e.g., frontend + backend), and some tickets only require explanation or configuration guidance rather than code changes.

Ticket:
- Title: {ticket_data.get('title', '')}
- Description: {ticket_data.get('description', '')[:500]}
- Tags: {', '.join(ticket_data.get('tags', []))}

Available repositories:
{repos_text}{user_hint_section}

Respond with ONLY a JSON object:
{{"repos": [{{"repo": "<repo_name>", "confidence": <0.0-1.0>}}, ...], "reasoning": "<brief explanation>"}}"""

        response = client.chat.completions.create(
            model=settings.openai_model,
            max_tokens=512,
            messages=[{"role": "user", "content": prompt}],
        )

        response_text = response.choices[0].message.content.strip()

        try:
            result = json.loads(response_text)
        except json.JSONDecodeError:
            start = response_text.find("{")
            end = response_text.rfind("}") + 1
            if start >= 0 and end > start:
                result = json.loads(response_text[start:end])
            else:
                logger.warning("Failed to parse LLM multi-repo resolution response")
                if self._repos:
                    return [(self._repos[0]["name"], 0.0)]
                return []

        repos = result.get("repos", [])
        if not repos:
            if self._repos:
                return [(self._repos[0]["name"], 0.0)]
            return []

        return [
            (r.get("repo", ""), float(r.get("confidence", 0.0)))
            for r in repos
            if r.get("repo")
        ]

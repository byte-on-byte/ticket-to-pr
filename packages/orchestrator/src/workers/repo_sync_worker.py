"""Worker that consumes repo.sync queue jobs to profile repos.

Routing logic:
- Full sync (trigger: installation.created, cron, manual, or no repos field)
  → calls sync_tenant_repos() which lists all repos from GitHub and profiles stale ones
- Targeted profiling (trigger: installation_repositories with specific added repos)
  → only profiles the listed repos, skipping the full GitHub API listing
- Removals only → no-op (DB already updated by ingestion)
"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert

from src.db.models import Tenant, RepoProfile
from src.db.session import async_session_factory
from src.jobs.repo_sync import sync_tenant_repos
from src.services.credential_reader import CredentialReader
from src.services.github_auth import get_installation_token
from src.services.repo_profiler import generate_profile_for_repo
from src.shared.logger import logger


async def process_repo_sync(job, token):
    """Process a repo.sync job."""
    data = job.data
    tenant_id = data["tenantId"]
    trigger = data.get("trigger", "unknown")
    repos = data.get("repos")

    log = logger.bind(job_id=job.id, tenant_id=tenant_id, trigger=trigger)
    log.info("Repo sync job started")

    async with async_session_factory() as session:
        # Load tenant
        result = await session.execute(
            select(Tenant).where(
                Tenant.tenant_id == tenant_id,
                Tenant.status == "active",
            )
        )
        tenant = result.scalar_one_or_none()
        if not tenant:
            log.warning("Tenant not found or inactive, skipping")
            return {"status": "skipped", "reason": "tenant_not_found"}

        # Determine sync mode
        added_repos = [r for r in (repos or []) if r.get("action") != "removed"]
        is_targeted = bool(added_repos) and trigger == "installation_repositories"

        if is_targeted:
            # Targeted profiling: only profile the specific repos that were added
            await _profile_specific_repos(session, tenant, added_repos, log)
        else:
            # Full sync: discover all repos from GitHub and profile stale ones
            await sync_tenant_repos(session, tenant)

    log.info("Repo sync job completed")
    return {"status": "completed", "tenantId": tenant_id}


async def _profile_specific_repos(session, tenant, repos, log):
    """Profile specific repos without doing a full GitHub API listing."""
    if not tenant.github_installation_id:
        log.warning("Tenant has no GitHub installation ID, skipping")
        return

    # Get installation token
    github_creds = await CredentialReader.get_credentials(
        "github", tenant.tenant_id, session
    )
    app_id = github_creds.get("appId") if github_creds else None
    private_key = github_creds.get("privateKey") if github_creds else None
    auth_token = await get_installation_token(
        tenant.github_installation_id,
        app_id=app_id,
        private_key=private_key,
    )
    llm_api_key = await CredentialReader.get_openai_compatible_api_key(
        tenant.tenant_id,
        session,
    )

    now = datetime.now(timezone.utc)

    for repo_info in repos:
        full_name = repo_info["fullName"]
        default_branch = repo_info.get("defaultBranch", "main")

        # Ensure the repo_profiles row exists (it should from the webhook handler)
        stmt = pg_insert(RepoProfile).values(
            tenant_id=tenant.tenant_id,
            repo_full_name=full_name,
            default_branch=default_branch,
            is_active=True,
            is_selected=False,
            last_synced_at=now,
        ).on_conflict_do_update(
            index_elements=["tenant_id", "repo_full_name"],
            set_={
                "is_active": True,
                "default_branch": default_branch,
                "last_synced_at": now,
                "updated_at": now,
            },
        )
        await session.execute(stmt)

        try:
            result = await session.execute(
                select(RepoProfile).where(
                    RepoProfile.tenant_id == tenant.tenant_id,
                    RepoProfile.repo_full_name == full_name,
                )
            )
            rp = result.scalar_one_or_none()
            if not rp:
                continue
            if not rp.is_selected:
                log.info("Skipping profile generation for unselected repo", repo=full_name)
                continue

            log.info("Generating profile for repo", repo=full_name)
            clone_url = f"https://github.com/{full_name}.git"
            profile = await generate_profile_for_repo(
                repo_name=full_name,
                clone_url=clone_url,
                branch=default_branch,
                auth_token=auth_token,
                openai_api_key=llm_api_key,
            )

            rp.profile = profile
            rp.description = profile.get("purpose", "")
            rp.last_profiled_at = now
            rp.updated_at = now
        except Exception as e:
            log.error("Failed to generate profile", repo=full_name, error=str(e))
            continue

    await session.commit()
    log.info("Targeted repo profiling complete", count=len(repos))

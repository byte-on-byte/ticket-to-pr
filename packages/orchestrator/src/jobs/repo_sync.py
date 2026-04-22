"""
Weekly repo sync job: discovers repos from GitHub and generates profiles per tenant.

Usage:
    python -m src.jobs.repo_sync
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone, timedelta

import httpx
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.models import Tenant, RepoProfile
from src.db.session import async_session_factory
from src.services.credential_reader import CredentialReader
from src.services.github_auth import get_installation_token
from src.services.repo_profiler import generate_profile_for_repo
from src.shared.logger import logger

PROFILE_STALE_DAYS = 7


async def _list_installation_repos(token: str) -> list[dict]:
    """List all repos accessible to the installation, handling pagination."""
    repos: list[dict] = []
    url = "https://api.github.com/installation/repositories"
    headers = {
        "Authorization": f"token {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }

    async with httpx.AsyncClient() as client:
        while url:
            response = await client.get(url, headers=headers, params={"per_page": 100})
            response.raise_for_status()
            data = response.json()
            repos.extend(data.get("repositories", []))

            # Check for next page via Link header
            link_header = response.headers.get("link", "")
            url = None
            if 'rel="next"' in link_header:
                for part in link_header.split(","):
                    if 'rel="next"' in part:
                        url = part.split(";")[0].strip().strip("<>")
                        break

    return repos


async def sync_tenant_repos(session: AsyncSession, tenant: Tenant) -> None:
    """Sync repos for a single tenant: discover from GitHub, upsert profiles, generate missing profiles."""
    log = logger.bind(tenant_id=tenant.tenant_id)

    if not tenant.github_installation_id:
        log.warning("Tenant has no GitHub installation ID, skipping")
        return

    # Get installation token (load credentials from DB)
    github_creds = await CredentialReader.get_credentials(
        "github", tenant.tenant_id, session
    )
    app_id = github_creds.get("appId") if github_creds else None
    private_key = github_creds.get("privateKey") if github_creds else None
    token = await get_installation_token(
        tenant.github_installation_id,
        app_id=app_id,
        private_key=private_key,
    )

    # List repos from GitHub
    github_repos = await _list_installation_repos(token)
    log.info("Repos discovered from GitHub", count=len(github_repos))
    llm_api_key = await CredentialReader.get_openai_compatible_api_key(
        tenant.tenant_id,
        session,
    )

    now = datetime.now(timezone.utc)
    discovered_names: set[str] = set()

    for gh_repo in github_repos:
        full_name = gh_repo["full_name"]
        default_branch = gh_repo.get("default_branch", "main")
        discovered_names.add(full_name)

        # Upsert repo_profiles row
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
                "default_branch": default_branch,
                "is_active": True,
                "last_synced_at": now,
                "updated_at": now,
            },
        )
        await session.execute(stmt)

    # Deactivate repos no longer in the installation
    result = await session.execute(
        select(RepoProfile).where(
            RepoProfile.tenant_id == tenant.tenant_id,
            RepoProfile.is_active.is_(True),
            RepoProfile.is_selected.is_(True),
        )
    )
    all_active = result.scalars().all()
    for rp in all_active:
        if rp.repo_full_name not in discovered_names:
            rp.is_active = False
            rp.updated_at = now
            log.info("Deactivated repo no longer in installation", repo=rp.repo_full_name)

    await session.flush()

    # Generate/refresh profiles for repos that need it
    stale_cutoff = now - timedelta(days=PROFILE_STALE_DAYS)
    result = await session.execute(
        select(RepoProfile).where(
            RepoProfile.tenant_id == tenant.tenant_id,
            RepoProfile.is_active.is_(True),
        )
    )
    active_repos = result.scalars().all()

    for rp in active_repos:
        needs_profile = (
            not rp.profile  # empty/no profile
            or rp.last_profiled_at is None
            or rp.last_profiled_at < stale_cutoff
        )
        if not needs_profile:
            continue

        log.info("Generating profile", repo=rp.repo_full_name)
        try:
            clone_url = f"https://github.com/{rp.repo_full_name}.git"
            profile = await generate_profile_for_repo(
                repo_name=rp.repo_full_name,
                clone_url=clone_url,
                branch=rp.default_branch,
                auth_token=token,
                openai_api_key=llm_api_key,
            )
            rp.profile = profile
            rp.description = profile.get("purpose", "")
            rp.last_profiled_at = now
            rp.updated_at = now
        except Exception as e:
            log.error("Failed to generate profile", repo=rp.repo_full_name, error=str(e))
            continue

    await session.commit()
    log.info("Tenant repo sync complete", total_repos=len(discovered_names))


async def run_sync() -> None:
    """Run repo sync for all active tenants."""
    logger.info("Starting repo sync for all tenants")

    async with async_session_factory() as session:
        result = await session.execute(
            select(Tenant).where(Tenant.status == "active")
        )
        tenants = result.scalars().all()

        logger.info("Active tenants found", count=len(tenants))

        for tenant in tenants:
            try:
                await sync_tenant_repos(session, tenant)
            except Exception as e:
                logger.error(
                    "Failed to sync tenant",
                    tenant_id=tenant.tenant_id,
                    error=str(e),
                )
                continue

    logger.info("Repo sync complete for all tenants")


if __name__ == "__main__":
    asyncio.run(run_sync())

"""Background cron that enqueues repo.sync jobs for all active tenants every 6 hours.

Serves as a safety net to catch missed webhooks and refresh stale profiles (>7 days).
Uses BullMQ jobId dedup to avoid overlapping with webhook-triggered syncs.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

from bullmq import Queue
from sqlalchemy import select

from src.config import settings
from src.db.models import Tenant
from src.db.session import async_session_factory
from src.shared.logger import logger

STARTUP_DELAY_SECONDS = 5 * 60  # Wait 5 minutes after startup
INTERVAL_SECONDS = 6 * 60 * 60  # Run every 6 hours


async def _enqueue_all_tenants() -> int:
    """Enqueue a repo.sync job for each active tenant. Returns count enqueued."""
    queue = Queue(
        "repo.sync",
        {"connection": {"host": settings.redis_host, "port": settings.redis_port}},
    )

    try:
        async with async_session_factory() as session:
            result = await session.execute(
                select(Tenant).where(Tenant.status == "active")
            )
            tenants = result.scalars().all()

        count = 0
        for tenant in tenants:
            job_id = f"repo-sync:{tenant.tenant_id}"
            await queue.add(
                "sync",
                {
                    "tenantId": tenant.tenant_id,
                    "trigger": "cron",
                    "enqueuedAt": datetime.now(timezone.utc).isoformat(),
                },
                {"jobId": job_id},
            )
            count += 1

        logger.info("Cron enqueued repo sync jobs", count=count)
        return count
    finally:
        await queue.close()


async def start_repo_sync_cron() -> None:
    """Background loop: wait after startup, then enqueue syncs every 6 hours."""
    logger.info(
        "Repo sync cron starting",
        startup_delay_s=STARTUP_DELAY_SECONDS,
        interval_s=INTERVAL_SECONDS,
    )

    await asyncio.sleep(STARTUP_DELAY_SECONDS)

    while True:
        try:
            await _enqueue_all_tenants()
        except Exception as e:
            logger.error("Repo sync cron failed", error=str(e))

        await asyncio.sleep(INTERVAL_SECONDS)

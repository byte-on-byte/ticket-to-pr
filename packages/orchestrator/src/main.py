import asyncio
import signal
from datetime import datetime, timezone

import redis.asyncio as aioredis
from bullmq import Queue, Worker

from src.config import settings
from src.shared.logger import logger
from src.db.models import AgentSession
from src.db.session import async_session_factory
from src.pipeline.runner import PipelineRunner
from src.pipeline.types import PipelineContext
from src.sessions.manager import SessionManager
from src.stages.repo_resolver import RepoResolverStage
from src.stages.context_assembly import ContextAssemblyStage
from src.stages.environment_setup import EnvironmentSetupStage
from src.stages.agent_launch import AgentLaunchStage
from src.streaming.progress import ProgressPublisher
from src.workers.agent_worker import process_agent_execute, process_agent_resume
from src.workers.repo_sync_worker import process_repo_sync
from src.sessions.monitor import monitor_loop
from src.jobs.repo_sync_cron import start_repo_sync_cron

session_mgr = SessionManager()


def build_pre_coding_pipeline(progress: ProgressPublisher | None = None) -> PipelineRunner:
    """Build the pre-coding pipeline that prepares everything for the agent worker.

    This pipeline:
    1. Resolves target repos
    2. Provisions environment + clones repos
    3. Assembles context (README, file structure)
    4. Builds the agent prompt + resolves credentials

    Triage/classification is handled by the coding agent itself.
    The actual agent execution happens in the agent worker (agent.execute queue).
    """
    stages = [
        RepoResolverStage(),
        EnvironmentSetupStage(),
        ContextAssemblyStage(),
        AgentLaunchStage(),
    ]
    return PipelineRunner(stages, progress=progress)


async def acquire_thread_lock(
    redis_client: aioredis.Redis,
    lock_key: str,
    ttl: int = 600,
    retry_interval: float = 5.0,
    max_wait: float = 300.0,
) -> bool:
    """Acquire a Redis lock for thread serialization. Returns True if acquired."""
    elapsed = 0.0
    while elapsed < max_wait:
        acquired = await redis_client.set(lock_key, "1", nx=True, ex=ttl)
        if acquired:
            return True
        await asyncio.sleep(retry_interval)
        elapsed += retry_interval
    return False


async def process_ticket_job(job, token):
    """Process a ticket.created job — run pre-coding pipeline then enqueue agent.execute."""
    log = logger.bind(job_id=job.id)
    log.info("Processing ticket", ticket_id=job.data.get("ticket", {}).get("id"))

    redis_client = None
    lock_key = None
    progress_pub = None

    try:
        ticket_data = job.data["ticket"]
        follow_up_context = job.data.get("followUpContext")
        ctx = PipelineContext.from_ticket(ticket_data, follow_up_context)
        progress_pub = ProgressPublisher(ctx.ticket_id)
        await progress_pub.connect()

        # Pass user's repo selection hint (from reply to a needs_input question)
        repo_hint = job.data.get("repoSelectionHint")
        if repo_hint:
            ctx.repo_selection_hint = repo_hint

        # Thread lock: serialize pipeline runs for the same thread
        thread_id = ticket_data.get("threadId")
        if thread_id:
            tenant_id = job.data.get("tenantId", "")
            source = ticket_data.get("source", "")
            lock_key = f"pipeline:thread-lock:{tenant_id}:{source}:{thread_id}"
            redis_client = aioredis.Redis(
                host=settings.redis_host,
                port=settings.redis_port,
            )
            log.info("Acquiring thread lock", lock_key=lock_key)
            acquired = await acquire_thread_lock(redis_client, lock_key)
            if not acquired:
                raise RuntimeError(f"Failed to acquire thread lock after 300s: {lock_key}")
            log.info("Thread lock acquired", lock_key=lock_key)

        # Run pre-coding pipeline (repo resolve → env setup → context → agent launch)
        pipeline = build_pre_coding_pipeline(progress=progress_pub)
        ctx = await pipeline.run(ctx)

        if ctx.error:
            # Pipeline failed before agent execution
            result = ctx.to_result()
            if progress_pub:
                await progress_pub.publish_pipeline_failed(ctx.error)
                await progress_pub.publish_done()
                if ctx.session_id:
                    async with async_session_factory() as db_session:
                        await session_mgr.set_pipeline_summary(
                            db_session,
                            ctx.session_id,
                            progress_pub.build_summary(),
                        )
                        await db_session.commit()
            await _publish_result(result)
            return result

        if ctx.needs_input:
            # Pipeline stage needs user input (e.g. repo resolver low confidence)
            local_session_mgr = SessionManager()
            async with async_session_factory() as db_session:
                session_id = await local_session_mgr.create(
                    db_session,
                    ticket_id=ctx.ticket_id,
                    tenant_id=ctx.tenant_id,
                    agent_backend="",
                    timeout_seconds=0,
                )
                await local_session_mgr.set_awaiting_input(
                    db_session, session_id, ctx.pending_question,
                )
                # Store original ticket data for re-enqueue on resume
                await local_session_mgr.set_result(db_session, session_id, {
                    "agentPhase": "repo_selection",
                    "originalTicket": ticket_data,
                    "tenantId": ctx.tenant_id,
                    "followUpContext": follow_up_context,
                })
                # Update agent_phase for resume worker to detect
                await db_session.execute(
                    AgentSession.__table__.update()
                    .where(AgentSession.__table__.c.id == session_id)
                    .values(agent_phase="repo_selection")
                )
                await db_session.commit()

            needs_input_payload = {
                "ticketId": ctx.ticket_id,
                "tenantId": ctx.tenant_id,
                "status": "needs_input",
                "classification": ctx.classification.value,
                "classificationConfidence": ctx.classification_confidence,
                "question": ctx.pending_question,
                "sessionId": session_id,
                "replyMetadata": ctx.reply_metadata,
                "completedAt": datetime.now(timezone.utc).strftime(
                    "%Y-%m-%dT%H:%M:%S.%f"
                )[:-3] + "Z",
            }
            await _publish_result(needs_input_payload)
            if progress_pub:
                async with async_session_factory() as db_session:
                    await session_mgr.set_pipeline_summary(
                        db_session,
                        session_id,
                        progress_pub.build_summary(),
                    )
                    await db_session.commit()
                await progress_pub.publish_done()

            log.info(
                "Pipeline needs user input",
                session_id=session_id,
                stage=ctx.stages_completed[-1] if ctx.stages_completed else "unknown",
            )
            return {"status": "needs_input", "sessionId": session_id}

        # Save pipeline summary BEFORE enqueuing agent job to avoid race
        pre_coding_summary = progress_pub.build_summary() if progress_pub else None
        if pre_coding_summary and ctx.session_id:
            async with async_session_factory() as db_session:
                await session_mgr.set_pipeline_summary(
                    db_session,
                    ctx.session_id,
                    pre_coding_summary,
                )
                await db_session.commit()

        # Enqueue agent.execute job for the agent worker
        agent_execute_payload = {
            "sessionId": ctx.session_id,
            "ticketId": ctx.ticket_id,
            "tenantId": ctx.tenant_id,
            "prompt": ctx.agent_prompt,
            "agentBackend": ctx.agent_backend,
            "agentCredentials": ctx.agent_credentials,
            "environmentBackend": ctx.environment_config.backend.value if ctx.environment_config else "local",
            "environmentConfig": ctx.environment_config.config if ctx.environment_config else {},
            "environmentMetadata": ctx.environment_info.metadata if ctx.environment_info else {},
            "environmentId": ctx.environment_info.environment_id if ctx.environment_info else "",
            "targetRepos": ctx.target_repos,
            "branchName": ctx.branch_name,
            "classification": ctx.classification.value,
            "classificationConfidence": ctx.classification_confidence,
            "replyMetadata": ctx.reply_metadata,
            "isFollowUp": ctx.is_follow_up,
            "previousPrUrl": ctx.previous_pr_url,
            "previousPrNumber": ctx.previous_pr_number,
            "timeoutSeconds": ctx.timeout_seconds,
            "repoProfiles": ctx.agent_repo_profiles,
            "tenantEnvironmentProfiles": ctx.tenant_environment_profiles,
            "ticketTitle": ctx.title,
            "ticketDescription": ctx.description,
            "preCodingStages": pre_coding_summary.get("stages", []) if pre_coding_summary else [],
        }
        if ctx.run_id:
            agent_execute_payload["runId"] = ctx.run_id

        execute_queue = Queue(
            "agent.execute",
            {"connection": {"host": settings.redis_host, "port": settings.redis_port}},
        )
        await execute_queue.add("execute", agent_execute_payload)
        await execute_queue.close()
        if progress_pub:
            await progress_pub.publish_agent_enqueued(ctx.session_id)

        log.info(
            "Agent execute job enqueued",
            session_id=ctx.session_id,
            backend=ctx.agent_backend,
        )

        return {"status": "enqueued", "sessionId": ctx.session_id}

    except Exception as e:
        log.error("Pre-coding pipeline failed", error=str(e))
        if progress_pub:
            await progress_pub.publish_pipeline_failed(str(e))
            await progress_pub.publish_done()

        # Push failure result
        failure_payload = {
            "ticketId": job.data["ticket"]["id"],
            "tenantId": job.data["tenantId"],
            "status": "failed",
            "classification": "unknown",
            "failureReason": str(e),
            "replyMetadata": job.data["ticket"].get("replyMetadata"),
            "completedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        }
        await _publish_result(failure_payload)
        raise
    finally:
        if progress_pub:
            await progress_pub.close()
        # Release thread lock
        if redis_client and lock_key:
            try:
                await redis_client.delete(lock_key)
                log.info("Thread lock released", lock_key=lock_key)
            except Exception:
                pass
            await redis_client.aclose()


async def _publish_result(payload: dict) -> None:
    """Publish result to agent.result queue."""
    result_queue = Queue(
        "agent.result",
        {"connection": {"host": settings.redis_host, "port": settings.redis_port}},
    )
    await result_queue.add("result", payload)
    await result_queue.close()


async def main():
    logger.info("Starting orchestrator workers")

    connection_opts = {"host": settings.redis_host, "port": settings.redis_port}

    # Pre-coding worker: handles ticket.created (fast, sync)
    ticket_worker = Worker(
        "ticket.created",
        process_ticket_job,
        {"connection": connection_opts},
    )

    # Agent worker: handles agent.execute (long timeout, low concurrency)
    agent_worker = Worker(
        "agent.execute",
        process_agent_execute,
        {
            "connection": connection_opts,
            "lockDuration": 3600000,  # 1 hour lock
            "concurrency": 3,
        },
    )

    # Resume worker: handles agent.resume (same config as agent worker)
    resume_worker = Worker(
        "agent.resume",
        process_agent_resume,
        {
            "connection": connection_opts,
            "lockDuration": 3600000,
            "concurrency": 3,
        },
    )

    # Repo sync worker: handles repo.sync (profile generation)
    repo_sync_worker = Worker(
        "repo.sync",
        process_repo_sync,
        {
            "connection": connection_opts,
            "lockDuration": 600000,  # 10 minutes (clone + LLM per repo)
            "concurrency": 2,
        },
    )

    # Start session monitor in background
    monitor_task = asyncio.create_task(monitor_loop())

    # Start repo sync cron in background
    repo_sync_cron_task = asyncio.create_task(start_repo_sync_cron())

    stop_event = asyncio.Event()

    def handle_signal(sig):
        logger.info("Received signal, shutting down", signal=sig)
        stop_event.set()

    loop = asyncio.get_event_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, handle_signal, sig)

    logger.info(
        "Workers started",
        queues=["ticket.created", "agent.execute", "agent.resume", "repo.sync"],
    )
    await stop_event.wait()

    logger.info("Closing workers")
    monitor_task.cancel()
    repo_sync_cron_task.cancel()
    await ticket_worker.close()
    await agent_worker.close()
    await resume_worker.close()
    await repo_sync_worker.close()
    logger.info("Workers stopped")


if __name__ == "__main__":
    asyncio.run(main())

import asyncio
import signal

import redis.asyncio as aioredis
from bullmq import Worker

from src.config import settings
from src.shared.logger import logger
from src.pipeline.runner import PipelineRunner
from src.pipeline.types import PipelineContext
from src.stages.triage import TriageStage
from src.stages.repo_resolver import RepoResolverStage
from src.stages.context_assembly import ContextAssemblyStage
from src.stages.coding import CodingStage
from src.stages.validation import ValidationStage


def build_pipeline() -> PipelineRunner:
    stages = [
        TriageStage(),
        RepoResolverStage(),
        ContextAssemblyStage(),
        CodingStage(),
        ValidationStage(),
    ]
    return PipelineRunner(stages)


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


async def process_job(job, token):
    log = logger.bind(job_id=job.id)
    log.info("Processing ticket", ticket_id=job.data.get("ticket", {}).get("id"))

    redis_client = None
    lock_key = None

    try:
        ticket_data = job.data["ticket"]
        follow_up_context = job.data.get("followUpContext")
        ctx = PipelineContext.from_ticket(ticket_data, follow_up_context)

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

        pipeline = build_pipeline()
        ctx = await pipeline.run(ctx)

        # Build result payload
        result = ctx.to_result()

        # Push result to agent.result queue
        from bullmq import Queue

        result_queue = Queue(
            "agent.result",
            {"connection": {"host": settings.redis_host, "port": settings.redis_port}},
        )
        await result_queue.add("result", result)
        await result_queue.close()

        log.info(
            "Ticket processed",
            ticket_id=ticket_data["id"],
            status=result["status"],
            classification=result.get("classification"),
        )

        return result

    except Exception as e:
        log.error("Pipeline failed", error=str(e))

        # Push failure result
        from bullmq import Queue

        result_queue = Queue(
            "agent.result",
            {"connection": {"host": settings.redis_host, "port": settings.redis_port}},
        )
        await result_queue.add(
            "result",
            {
                "ticketId": job.data["ticket"]["id"],
                "tenantId": job.data["tenantId"],
                "status": "failed",
                "classification": "unknown",
                "failureReason": str(e),
                "replyMetadata": job.data["ticket"].get("replyMetadata"),
                "completedAt": __import__("datetime").datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
            },
        )
        await result_queue.close()
        raise
    finally:
        # Release thread lock
        if redis_client and lock_key:
            try:
                await redis_client.delete(lock_key)
                log.info("Thread lock released", lock_key=lock_key)
            except Exception:
                pass
            await redis_client.aclose()


async def main():
    logger.info("Starting orchestrator worker")

    worker = Worker(
        "ticket.created",
        process_job,
        {"connection": {"host": settings.redis_host, "port": settings.redis_port}},
    )

    stop_event = asyncio.Event()

    def handle_signal(sig):
        logger.info("Received signal, shutting down", signal=sig)
        stop_event.set()

    loop = asyncio.get_event_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, handle_signal, sig)

    logger.info("Worker started, waiting for jobs")
    await stop_event.wait()

    logger.info("Closing worker")
    await worker.close()
    logger.info("Worker stopped")


if __name__ == "__main__":
    asyncio.run(main())

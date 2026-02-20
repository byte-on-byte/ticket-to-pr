import asyncio
import signal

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


async def process_job(job, token):
    log = logger.bind(job_id=job.id)
    log.info("Processing ticket", ticket_id=job.data.get("ticket", {}).get("id"))

    try:
        ticket_data = job.data["ticket"]
        ctx = PipelineContext.from_ticket(ticket_data)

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

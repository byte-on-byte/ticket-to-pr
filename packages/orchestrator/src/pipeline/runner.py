from __future__ import annotations

import time

from src.pipeline.types import PipelineContext, PipelineStage
from src.shared.logger import logger


class PipelineRunner:
    def __init__(self, stages: list[PipelineStage]):
        self.stages = stages

    async def run(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(ticket_id=ctx.ticket_id)
        log.info("Pipeline started", stages=[s.name for s in self.stages])

        for stage in self.stages:
            stage_log = log.bind(stage=stage.name)

            try:
                if not await stage.should_run(ctx):
                    stage_log.info("Stage skipped")
                    continue

                stage_log.info("Stage starting")
                start_time = time.monotonic()

                ctx = await stage.execute(ctx)

                elapsed = time.monotonic() - start_time
                ctx.stages_completed.append(stage.name)
                stage_log.info("Stage completed", duration_seconds=round(elapsed, 2))

                if ctx.needs_input:
                    stage_log.info("Stage requested user input, stopping pipeline")
                    break

            except Exception as e:
                stage_log.error("Stage failed", error=str(e))
                ctx.error = str(e)
                ctx.failed_stage = stage.name
                break

        log.info(
            "Pipeline finished",
            stages_completed=ctx.stages_completed,
            classification=ctx.classification.value,
            has_error=ctx.error is not None,
        )

        return ctx

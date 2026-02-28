from __future__ import annotations

import time

from src.pipeline.types import PipelineContext, PipelineStage
from src.shared.logger import logger
from src.streaming.progress import ProgressPublisher, extract_stage_output


class PipelineRunner:
    def __init__(
        self,
        stages: list[PipelineStage],
        progress: ProgressPublisher | None = None,
    ):
        self.stages = stages
        self.progress = progress

    async def run(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(ticket_id=ctx.ticket_id)
        log.info("Pipeline started", stages=[s.name for s in self.stages])
        if self.progress:
            await self.progress.publish_pipeline_start()

        for stage in self.stages:
            stage_log = log.bind(stage=stage.name)
            start_time = time.monotonic()

            try:
                if not await stage.should_run(ctx):
                    stage_log.info("Stage skipped")
                    if self.progress:
                        await self.progress.publish_stage_skipped(stage.name)
                    continue

                stage_log.info("Stage starting")
                if self.progress:
                    await self.progress.publish_stage_start(stage.name)

                ctx = await stage.execute(ctx)

                elapsed = time.monotonic() - start_time
                ctx.stages_completed.append(stage.name)
                stage_log.info("Stage completed", duration_seconds=round(elapsed, 2))
                if self.progress:
                    stage_output = extract_stage_output(stage.name, ctx)
                    await self.progress.publish_stage_complete(stage.name, elapsed, stage_output)

                if ctx.needs_input:
                    stage_log.info("Stage requested user input, stopping pipeline")
                    break

            except Exception as e:
                elapsed = time.monotonic() - start_time
                stage_log.error("Stage failed", error=str(e))
                if self.progress:
                    await self.progress.publish_stage_failed(stage.name, str(e), elapsed)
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

import pytest
from unittest.mock import AsyncMock, MagicMock

from src.pipeline.types import PipelineContext, PipelineStage, TicketClassification
from src.pipeline.runner import PipelineRunner


class MockStage(PipelineStage):
    def __init__(self, stage_name: str, should_run_val: bool = True, raises: Exception | None = None):
        self._name = stage_name
        self._should_run_val = should_run_val
        self._raises = raises
        self.executed = False

    @property
    def name(self) -> str:
        return self._name

    async def should_run(self, ctx: PipelineContext) -> bool:
        return self._should_run_val

    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        if self._raises:
            raise self._raises
        self.executed = True
        return ctx


@pytest.mark.asyncio
async def test_sequential_execution():
    stage1 = MockStage("stage1")
    stage2 = MockStage("stage2")
    stage3 = MockStage("stage3")

    runner = PipelineRunner([stage1, stage2, stage3])
    ctx = PipelineContext(ticket_id="test-123")
    result = await runner.run(ctx)

    assert stage1.executed
    assert stage2.executed
    assert stage3.executed
    assert result.stages_completed == ["stage1", "stage2", "stage3"]
    assert result.error is None


@pytest.mark.asyncio
async def test_should_run_skip():
    stage1 = MockStage("stage1")
    stage2 = MockStage("stage2", should_run_val=False)
    stage3 = MockStage("stage3")

    runner = PipelineRunner([stage1, stage2, stage3])
    ctx = PipelineContext(ticket_id="test-123")
    result = await runner.run(ctx)

    assert stage1.executed
    assert not stage2.executed
    assert stage3.executed
    assert result.stages_completed == ["stage1", "stage3"]


@pytest.mark.asyncio
async def test_error_short_circuit():
    stage1 = MockStage("stage1")
    stage2 = MockStage("stage2", raises=ValueError("something broke"))
    stage3 = MockStage("stage3")

    runner = PipelineRunner([stage1, stage2, stage3])
    ctx = PipelineContext(ticket_id="test-123")
    result = await runner.run(ctx)

    assert stage1.executed
    assert not stage3.executed
    assert result.error == "something broke"
    assert result.failed_stage == "stage2"
    assert result.stages_completed == ["stage1"]


@pytest.mark.asyncio
async def test_empty_pipeline():
    runner = PipelineRunner([])
    ctx = PipelineContext(ticket_id="test-123")
    result = await runner.run(ctx)

    assert result.stages_completed == []
    assert result.error is None

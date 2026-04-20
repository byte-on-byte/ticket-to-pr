import asyncio

import pytest

from src.streaming.publisher import StreamPublisher


class BlockingHistoryStore:
    def __init__(self) -> None:
        self._release = asyncio.Event()

    async def load(self, _session_id: str) -> list[dict]:
        await self._release.wait()
        return [
            {"seq": 1, "type": "chunk", "text": "history-1"},
            {"seq": 2, "type": "chunk", "text": "history-2"},
        ]

    def release(self) -> None:
        self._release.set()


@pytest.mark.asyncio
async def test_replay_then_subscribe_buffers_live_chunks_during_history_replay():
    history_store = BlockingHistoryStore()
    publisher = StreamPublisher("session-123", history_store=history_store)
    delivered: list[dict] = []
    replay_started = asyncio.Event()

    async def on_chunk(chunk: dict) -> None:
        delivered.append(chunk)
        if chunk.get("seq") == 1:
            replay_started.set()

    async def live_subscriber(_session_id: str, callback):
        async def emit() -> None:
            await callback({"seq": 2, "type": "chunk", "text": "live-duplicate"})
            history_store.release()
            await replay_started.wait()
            await callback({"seq": 3, "type": "chunk", "text": "live-after-replay"})

        task = asyncio.create_task(emit())

        async def unsubscribe() -> None:
            await task

        return unsubscribe

    publisher.live_subscriber = live_subscriber

    unsubscribe = await publisher.replay_then_subscribe("session-123", on_chunk)
    if unsubscribe is not None:
        await unsubscribe()

    assert [chunk["seq"] for chunk in delivered] == [1, 2, 3]
    assert [chunk["text"] for chunk in delivered] == [
        "history-1",
        "history-2",
        "live-after-replay",
    ]

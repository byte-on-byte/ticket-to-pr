"""StreamPublisher — publishes agent output chunks to Redis for live streaming.

Chunks are both PUBLISHed (for live subscribers) and RPUSHed to a list
(for history replay). The list gets a 24h TTL after the stream ends.
"""

from __future__ import annotations

import json
import time
from typing import Any, Awaitable, Callable

import redis.asyncio as aioredis

from src.config import settings
from src.shared.logger import logger

LiveCallback = Callable[[dict[str, Any]], Awaitable[None]]
Unsubscribe = Callable[[], Awaitable[None]]


def _chunk_identity(chunk: dict[str, Any]) -> str:
    seq = chunk.get("seq")
    if seq is not None:
        return f"seq:{seq}"
    sequence = chunk.get("sequence")
    if sequence is not None:
        return f"sequence:{sequence}"
    return json.dumps(chunk, sort_keys=True, separators=(",", ":"))


class StreamPublisher:
    """Best-effort publisher: Redis errors are logged at debug level and never
    propagate to the caller, so streaming never blocks agent execution."""

    def __init__(
        self,
        session_id: str,
        *,
        history_store: Any | None = None,
        live_subscriber: Callable[[str, LiveCallback], Awaitable[Unsubscribe | None]] | None = None,
    ) -> None:
        self._session_id = session_id
        self._channel = f"session:progress:{session_id}"
        self._list_key = f"session:log:{session_id}"
        self._seq = 0
        self._redis: aioredis.Redis | None = None
        self.history_store = history_store
        self.live_subscriber = live_subscriber
        self._log = logger.bind(session_id=session_id, component="stream_publisher")

    async def connect(self) -> None:
        try:
            self._redis = aioredis.Redis(
                host=settings.redis_host,
                port=settings.redis_port,
                password=settings.redis_password or None,
                decode_responses=True,
            )
            # Quick connectivity check
            await self._redis.ping()
        except Exception as exc:
            self._log.debug("StreamPublisher connect failed", error=str(exc))
            self._redis = None

    async def publish_chunk(self, chunk) -> None:
        """Publish a single StreamChunk. Safe to call even if connect() failed."""
        if not self._redis:
            return
        try:
            self._seq += 1
            payload = json.dumps({
                "type": "chunk",
                "text": chunk.text,
                "stream": chunk.stream,
                "timestamp": chunk.timestamp or time.time(),
                "seq": self._seq,
            })
            pipe = self._redis.pipeline(transaction=False)
            pipe.publish(self._channel, payload)
            pipe.rpush(self._list_key, payload)
            await pipe.execute()
        except Exception as exc:
            self._log.debug("publish_chunk failed", error=str(exc))

    async def publish_done(self) -> None:
        """Signal that the stream is complete and set a 6h TTL on the log list."""
        if not self._redis:
            return
        try:
            done_payload = json.dumps({"type": "done", "seq": self._seq + 1})
            pipe = self._redis.pipeline(transaction=False)
            pipe.publish(self._channel, done_payload)
            pipe.rpush(self._list_key, done_payload)
            pipe.expire(self._list_key, 21600)  # 6 hours
            await pipe.execute()
        except Exception as exc:
            self._log.debug("publish_done failed", error=str(exc))

    async def load_history(self, session_id: str | None = None) -> list[dict[str, Any]]:
        target_session_id = session_id or self._session_id
        if self.history_store is not None:
            return await self.history_store.load(target_session_id)
        if not self._redis:
            return []

        list_key = f"session:log:{target_session_id}"
        try:
            history = await self._redis.lrange(list_key, 0, -1)
        except Exception as exc:
            self._log.debug("load_history failed", error=str(exc))
            return []

        loaded: list[dict[str, Any]] = []
        for item in history:
            try:
                decoded = json.loads(item)
            except json.JSONDecodeError:
                continue
            if isinstance(decoded, dict):
                loaded.append(decoded)
        return loaded

    async def subscribe_live(
        self,
        session_id: str,
        on_chunk: LiveCallback,
    ) -> Unsubscribe | None:
        if self.live_subscriber is not None:
            return await self.live_subscriber(session_id, on_chunk)
        return None

    async def replay_then_subscribe(
        self,
        session_id: str,
        on_chunk: LiveCallback,
    ) -> Unsubscribe | None:
        buffered_live: list[dict[str, Any]] = []
        seen: set[str] = set()
        replay_complete = False

        async def handoff_chunk(chunk: dict[str, Any]) -> None:
            nonlocal replay_complete
            if not replay_complete:
                buffered_live.append(chunk)
                return
            identity = _chunk_identity(chunk)
            if identity in seen:
                return
            seen.add(identity)
            await on_chunk(chunk)

        unsubscribe = await self.subscribe_live(session_id, handoff_chunk)
        history = await self.load_history(session_id)
        for chunk in history:
            identity = _chunk_identity(chunk)
            if identity in seen:
                continue
            seen.add(identity)
            await on_chunk(chunk)

        replay_complete = True
        for chunk in buffered_live:
            identity = _chunk_identity(chunk)
            if identity in seen:
                continue
            seen.add(identity)
            await on_chunk(chunk)

        return unsubscribe

    async def close(self) -> None:
        if self._redis:
            try:
                await self._redis.aclose()
            except Exception:
                pass
            self._redis = None

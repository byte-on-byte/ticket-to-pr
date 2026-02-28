"""StreamPublisher — publishes agent output chunks to Redis for live streaming.

Chunks are both PUBLISHed (for live subscribers) and RPUSHed to a list
(for history replay). The list gets a 24h TTL after the stream ends.
"""

from __future__ import annotations

import json
import time

import redis.asyncio as aioredis

from src.config import settings
from src.shared.logger import logger


class StreamPublisher:
    """Best-effort publisher: Redis errors are logged at debug level and never
    propagate to the caller, so streaming never blocks agent execution."""

    def __init__(self, session_id: str) -> None:
        self._session_id = session_id
        self._channel = f"session:progress:{session_id}"
        self._list_key = f"session:log:{session_id}"
        self._seq = 0
        self._redis: aioredis.Redis | None = None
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

    async def close(self) -> None:
        if self._redis:
            try:
                await self._redis.aclose()
            except Exception:
                pass
            self._redis = None

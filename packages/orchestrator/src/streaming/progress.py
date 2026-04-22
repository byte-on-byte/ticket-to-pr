"""Ticket-scoped progress streaming and summary builder.

Publishes lifecycle events for the full pipeline to Redis:
- PUBLISH for live subscribers
- RPUSH for history replay

Also keeps an in-memory condensed summary that can be persisted to DB.
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Any, Awaitable, Callable

import redis.asyncio as aioredis

from src.config import settings
from src.shared.logger import logger

if TYPE_CHECKING:
    from src.pipeline.types import PipelineContext


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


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


def extract_stage_output(stage_name: str, ctx: "PipelineContext") -> dict[str, Any]:
    """Extract stage-specific key outputs for UI visibility."""
    if stage_name == "repo_resolver":
        return {
            "target_repos": ctx.target_repos or [],
            "resolution_methods": ctx.repo_resolution_methods or {},
        }
    if stage_name == "environment_setup":
        backend = None
        if ctx.environment_config:
            backend = ctx.environment_config.backend.value
        return {
            "session_id": ctx.session_id,
            "environment_id": (
                ctx.environment_info.environment_id if ctx.environment_info else None
            ),
            "backend": backend,
        }
    if stage_name == "context_assembly":
        return {
            "context_length": len(ctx.assembled_context or ""),
            "files_found": len(ctx.relevant_files or []),
            "repo_count": len(ctx.target_repos or []),
        }
    if stage_name == "agent_launch":
        return {
            "backend": ctx.agent_backend,
            "prompt_length": len(ctx.agent_prompt or ""),
            "branch_name": ctx.branch_name,
            "repo_profiles_count": len(ctx.agent_repo_profiles or {}),
        }
    return {}


class ProgressPublisher:
    """Best-effort ticket progress publisher for full lifecycle observability."""

    def __init__(
        self,
        ticket_id: str,
        *,
        history_store: Any | None = None,
        live_subscriber: Callable[[str, LiveCallback], Awaitable[Unsubscribe | None]] | None = None,
    ) -> None:
        self._ticket_id = ticket_id
        self._channel = f"ticket:progress:{ticket_id}"
        self._list_key = f"ticket:log:{ticket_id}"
        self._seq = 0
        self._redis: aioredis.Redis | None = None
        self.history_store = history_store
        self.live_subscriber = live_subscriber
        self._log = logger.bind(ticket_id=ticket_id, component="progress_publisher")

        # In-memory summary that can be persisted once per run.
        self._summary_started_at = _iso_now()
        self._stages: dict[str, dict[str, Any]] = {}
        self._stage_order: list[str] = []
        self._agent: dict[str, Any] = {}

    async def connect(self) -> None:
        try:
            self._redis = aioredis.Redis(
                host=settings.redis_host,
                port=settings.redis_port,
                password=settings.redis_password or None,
                decode_responses=True,
            )
            await self._redis.ping()
        except Exception as exc:
            self._log.debug("ProgressPublisher connect failed", error=str(exc))
            self._redis = None

    async def _publish(self, payload: dict[str, Any]) -> None:
        if not self._redis:
            return
        try:
            self._seq += 1
            payload["seq"] = self._seq
            payload.setdefault("timestamp", time.time())
            encoded = json.dumps(payload)
            pipe = self._redis.pipeline(transaction=False)
            pipe.publish(self._channel, encoded)
            pipe.rpush(self._list_key, encoded)
            await pipe.execute()
        except Exception as exc:
            self._log.debug("progress publish failed", error=str(exc))

    async def publish_pipeline_start(self) -> None:
        await self._publish({"type": "pipeline_start", "ticket_id": self._ticket_id})

    async def publish_pipeline_failed(self, error: str) -> None:
        await self._publish({
            "type": "pipeline_failed",
            "ticket_id": self._ticket_id,
            "error": error,
        })

    async def publish_stage_start(self, stage_name: str) -> None:
        started_at = _iso_now()
        if stage_name not in self._stages:
            self._stage_order.append(stage_name)
            self._stages[stage_name] = {"name": stage_name}
        self._stages[stage_name].update({
            "status": "running",
            "started_at": started_at,
        })
        await self._publish({"type": "stage_start", "stage": stage_name, "started_at": started_at})

    async def publish_stage_complete(
        self,
        stage_name: str,
        duration_seconds: float,
        output: dict[str, Any] | None = None,
    ) -> None:
        started_at = self._stages.get(stage_name, {}).get("started_at", _iso_now())
        duration_ms = int(round(duration_seconds * 1000))
        stage = self._stages.setdefault(stage_name, {"name": stage_name})
        stage.update({
            "status": "completed",
            "started_at": started_at,
            "duration_ms": duration_ms,
            "output": output or {},
        })
        if stage_name not in self._stage_order:
            self._stage_order.append(stage_name)
        await self._publish({
            "type": "stage_complete",
            "stage": stage_name,
            "started_at": started_at,
            "duration_ms": duration_ms,
            "output": output or {},
        })

    async def publish_stage_skipped(self, stage_name: str) -> None:
        stage = self._stages.setdefault(stage_name, {"name": stage_name})
        stage.update({"status": "skipped"})
        if stage_name not in self._stage_order:
            self._stage_order.append(stage_name)
        await self._publish({"type": "stage_skipped", "stage": stage_name})

    async def publish_stage_failed(
        self,
        stage_name: str,
        error: str,
        duration_seconds: float | None = None,
    ) -> None:
        stage = self._stages.setdefault(stage_name, {"name": stage_name})
        stage["status"] = "failed"
        stage["error"] = error
        if duration_seconds is not None:
            stage["duration_ms"] = int(round(duration_seconds * 1000))
        if stage_name not in self._stage_order:
            self._stage_order.append(stage_name)
        await self._publish({
            "type": "stage_failed",
            "stage": stage_name,
            "error": error,
            "duration_ms": stage.get("duration_ms"),
        })

    async def publish_agent_enqueued(self, session_id: str | None) -> None:
        await self._publish({
            "type": "agent_enqueued",
            "ticket_id": self._ticket_id,
            "session_id": session_id,
        })

    async def publish_agent_start(
        self,
        session_id: str | None,
        backend: str | None,
        phase: str = "coding",
    ) -> None:
        started_at = _iso_now()
        self._agent.update({
            "started_at": started_at,
            "backend": backend,
            "phase": phase,
            "session_id": session_id,
        })
        await self._publish({
            "type": "agent_start",
            "started_at": started_at,
            "session_id": session_id,
            "backend": backend,
            "phase": phase,
        })

    async def publish_agent_phase(self, phase: str) -> None:
        self._agent["phase"] = phase
        await self._publish({"type": "agent_phase", "phase": phase})

    async def publish_chunk(self, chunk, session_id: str | None = None) -> None:
        await self._publish({
            "type": "chunk",
            "text": chunk.text,
            "stream": chunk.stream,
            "timestamp": chunk.timestamp or time.time(),
            "session_id": session_id,
        })

    async def publish_runtime_event(
        self,
        event_name: str,
        event_payload: dict[str, Any],
        *,
        session_id: str | None = None,
    ) -> None:
        await self._publish({
            "type": "codex_event",
            "eventName": event_name,
            "eventPayload": event_payload,
            "session_id": session_id,
        })

    async def publish_agent_complete(
        self,
        outcome: str,
        session_id: str | None = None,
    ) -> None:
        completed_at = _iso_now()
        started_at = self._agent.get("started_at")
        duration_ms = None
        if started_at:
            try:
                start_dt = datetime.fromisoformat(started_at)
                end_dt = datetime.fromisoformat(completed_at)
                duration_ms = int((end_dt - start_dt).total_seconds() * 1000)
            except Exception:
                duration_ms = None
        self._agent.update({
            "completed_at": completed_at,
            "duration_ms": duration_ms,
            "outcome": outcome,
            "session_id": session_id or self._agent.get("session_id"),
        })
        await self._publish({
            "type": "agent_complete",
            "completed_at": completed_at,
            "duration_ms": duration_ms,
            "outcome": outcome,
            "session_id": session_id,
        })

    def build_summary(self) -> dict[str, Any]:
        stages: list[dict[str, Any]] = []
        for name in self._stage_order:
            stage = dict(self._stages.get(name, {}))
            stage.setdefault("name", name)
            stages.append(stage)

        total_duration_ms = None
        try:
            start_dt = datetime.fromisoformat(self._summary_started_at)
            total_duration_ms = int(
                (datetime.now(timezone.utc) - start_dt).total_seconds() * 1000
            )
        except Exception:
            total_duration_ms = None

        return {
            "stages": stages,
            "agent": self._agent or None,
            "total_duration_ms": total_duration_ms,
            "generated_at": _iso_now(),
        }

    async def publish_done(self) -> None:
        await self._publish({"type": "done"})
        if not self._redis:
            return
        try:
            await self._redis.expire(self._list_key, 21600)  # 6h
        except Exception as exc:
            self._log.debug("ProgressPublisher expire failed", error=str(exc))

    async def load_history(self, ticket_id: str | None = None) -> list[dict[str, Any]]:
        target_ticket_id = ticket_id or self._ticket_id
        if self.history_store is not None:
            return await self.history_store.load(target_ticket_id)
        if not self._redis:
            return []

        list_key = f"ticket:log:{target_ticket_id}"
        try:
            history = await self._redis.lrange(list_key, 0, -1)
        except Exception as exc:
            self._log.debug("ProgressPublisher load_history failed", error=str(exc))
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
        ticket_id: str,
        on_chunk: LiveCallback,
    ) -> Unsubscribe | None:
        if self.live_subscriber is not None:
            return await self.live_subscriber(ticket_id, on_chunk)
        return None

    async def replay_then_subscribe(
        self,
        ticket_id: str,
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

        unsubscribe = await self.subscribe_live(ticket_id, handoff_chunk)
        history = await self.load_history(ticket_id)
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

from __future__ import annotations

import hashlib
import inspect
import json
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Awaitable, Callable
from uuid import uuid4

from sqlalchemy import select, update

from src.config import settings
from src.db.models import AgentRun, RuntimeSpec as RuntimeSpecModel, TenantRuntimeProfile
from src.db.session import async_session_factory
from src.environments.types import StreamChunk
from src.observability.artifact_store import register_artifact
from src.observability.event_journal import register_events
from src.runtime.catalog import RuntimeCatalog
from src.runtime.codex_executor import run_codex
from src.runtime.materializer import materialize_runtime
from src.runtime.resolver import DEFAULT_MODEL, DEFAULT_OBSERVABILITY_POLICY, resolve_runtime_spec
from src.sessions.manager import SessionManager
from src.stages.result_collection import detect_outcome


session_mgr = SessionManager()
ChunkPublisher = Callable[[StreamChunk], Awaitable[None]]


@dataclass(frozen=True)
class Phase1ControlPlaneResult:
    run_id: str
    runtime_profile_id: str | None
    runtime_spec_id: str
    runtime_spec: object | None
    outcome: dict
    artifact_keys: list[str]
    event_stats: dict[str, int]


async def ensure_agent_run(
    db_session,
    *,
    ticket_id: str,
    tenant_id: str,
    session_id: str,
    target_repos: list[str] | None = None,
) -> str:
    run_id = uuid4()
    agent_run = AgentRun(
        id=run_id,
        tenant_id=tenant_id,
        ticket_id=ticket_id,
        session_id=session_id,
        status="queued",
        target_repo=",".join(target_repos or []) or None,
        started_at=datetime.now(timezone.utc),
    )
    db_session.add(agent_run)
    await db_session.flush()
    return str(run_id)


async def update_agent_run(
    db_session,
    *,
    run_id: str,
    status: str,
    runtime_spec_id: str | None = None,
    error_message: str | None = None,
    branch_name: str | None = None,
    completed_at: datetime | None = None,
    duration_seconds: float | None = None,
) -> None:
    values: dict[str, object] = {"status": status}
    if runtime_spec_id is not None:
        values["runtime_spec_id"] = runtime_spec_id
    if error_message is not None:
        values["error_message"] = error_message
    if branch_name is not None:
        values["branch_name"] = branch_name
    if completed_at is not None:
        values["completed_at"] = completed_at
    if duration_seconds is not None:
        values["duration_seconds"] = duration_seconds

    await db_session.execute(
        update(AgentRun).where(AgentRun.id == run_id).values(**values)
    )


async def execute_phase1_control_plane(
    *,
    payload: dict,
    environment,
    workspace_root: Path | None = None,
    on_chunk: ChunkPublisher | None = None,
) -> Phase1ControlPlaneResult:
    async with async_session_factory() as db_session:
        template_root = Path(settings.codex_home_template).expanduser() if settings.codex_home_template else Path()
        catalog = RuntimeCatalog.from_codex_home(template_root)
        return await run_phase1_runtime(
            job_data=payload,
            environment=environment,
            db_session=db_session,
            catalog=catalog,
            prompt=payload["prompt"],
            attempt=int(payload.get("resumeCount") or 0),
            workspace_root=workspace_root,
            on_chunk=on_chunk,
        )


async def run_phase1_runtime(
    *,
    job_data: dict,
    environment,
    db_session,
    catalog: RuntimeCatalog,
    prompt: str,
    attempt: int = 0,
    workspace_root: Path | None = None,
    on_chunk: ChunkPublisher | None = None,
) -> Phase1ControlPlaneResult:
    tenant_id = job_data["tenantId"]
    session_id = job_data["sessionId"]
    run_id = job_data["runId"]
    runtime_profile = job_data.get("runtimeProfile") or await load_runtime_profile(
        db_session,
        tenant_id=tenant_id,
        runtime_profile_id=job_data.get("runtimeProfileId"),
    )
    runtime_profile_id = runtime_profile.get("id") or runtime_profile.get("runtimeProfileId")
    runtime_spec = await _maybe_await(resolve_runtime_spec(
        catalog=catalog,
        tenant_id=tenant_id,
        profile=runtime_profile,
        environment={
            "backend": job_data["environmentBackend"],
            "config": job_data.get("environmentConfig", {}),
        },
    ))
    await _persist_runtime_spec(db_session, runtime_spec)
    await update_agent_run(
        db_session,
        run_id=run_id,
        status="running",
        runtime_spec_id=runtime_spec.id,
    )
    await _maybe_await(db_session.commit())

    template_root = Path(settings.codex_home_template).expanduser() if settings.codex_home_template else Path()
    local_workspace_root = workspace_root or Path(
        tempfile.mkdtemp(prefix=f"ttpr-phase1-{run_id[:8]}-")
    )
    materialized_runtime = await _maybe_await(materialize_runtime(
        spec=runtime_spec,
        workspace_root=local_workspace_root,
        codex_home_template=template_root,
    ))

    sequence = int(job_data.get("lastEventSequence") or 0)
    captured_events = 0
    persisted_events = 0
    codex_thread_id: str | None = None

    async def _handle_event(event) -> None:
        nonlocal sequence, captured_events, persisted_events, codex_thread_id
        captured_events += 1
        event_name = getattr(event, "name", "unknown")
        event_payload = dict(getattr(event, "payload", {}) or {})
        candidate_session_id = (
            event_payload.get("session_id")
            or event_payload.get("sessionId")
        )
        if candidate_session_id and not codex_thread_id:
            codex_thread_id = str(candidate_session_id)
        if event_name == "thread.started":
            codex_thread_id = (
                event_payload.get("thread_id")
                or event_payload.get("threadId")
                or event_payload.get("id")
            )
        if runtime_spec.observability_policy.get("workflowEvents", True):
            persisted = await register_events(
                db_session,
                tenant_id=tenant_id,
                run_id=run_id,
                session_id=session_id,
                runtime_spec_id=runtime_spec.id,
                start_sequence=sequence,
                events=[{"name": event_name, "payload": event_payload}],
            )
            if persisted:
                persisted_events += len(persisted)
                sequence = persisted[-1]["sequence"]
                await session_mgr.store_metadata(
                    db_session,
                    session_id,
                    codex_thread_id=codex_thread_id,
                    last_event_sequence=sequence,
                )
                await _maybe_await(db_session.commit())
        if on_chunk is not None and event_name in {"stdout.line", "stderr.line"}:
            await on_chunk(
                StreamChunk(
                    text=str(event_payload.get("text", "")),
                    stream="stderr" if event_name == "stderr.line" else "stdout",
                )
            )

    await run_codex(
        environment=environment,
        materialized_runtime=materialized_runtime,
        prompt=prompt,
        api_key=job_data.get("agentCredentials", {}).get("apiKey") or settings.codex_api_key or None,
        resume_session_id=job_data.get("resumeSessionId"),
        on_event=_handle_event,
    )
    outcome = await _maybe_await(detect_outcome(environment))
    artifact_keys = []
    if runtime_spec.observability_policy.get("workflowArtifacts", True):
        artifact_keys = await _persist_artifacts(
            tenant_id=tenant_id,
            session_id=session_id,
            run_id=run_id,
            runtime_spec_id=runtime_spec.id,
            materialized_runtime=materialized_runtime,
            environment=environment,
            db_session=db_session,
            attempt=attempt,
        )
    await session_mgr.store_metadata(
        db_session,
        session_id,
        llm_model=runtime_spec.model,
        codex_thread_id=codex_thread_id,
        last_event_sequence=sequence,
        mcp_servers_loaded=runtime_spec.mcp_servers,
    )
    await _maybe_await(db_session.commit())

    return Phase1ControlPlaneResult(
        run_id=run_id,
        runtime_profile_id=runtime_profile_id,
        runtime_spec_id=runtime_spec.id,
        runtime_spec=runtime_spec,
        outcome=outcome,
        artifact_keys=artifact_keys,
        event_stats={
            "captured": captured_events,
            "persisted": persisted_events,
            "lastSequence": sequence,
        },
    )


async def _persist_runtime_spec(db_session, runtime_spec) -> None:
    payload = runtime_spec.to_payload()
    add_result = db_session.add(
        RuntimeSpecModel(
            id=runtime_spec.id,
            tenant_id=runtime_spec.tenant_id,
            runtime_profile_id=runtime_spec.runtime_profile_id,
            content=payload,
            content_sha256=hashlib.sha256(
                json.dumps(payload, sort_keys=True).encode("utf-8")
            ).hexdigest(),
        )
    )
    if inspect.isawaitable(add_result):
        await add_result
    await db_session.flush()


async def _persist_artifacts(
    *,
    tenant_id: str,
    session_id: str,
    run_id: str,
    runtime_spec_id: str,
    materialized_runtime,
    environment,
    db_session,
    attempt: int,
) -> list[str]:
    specs = [
        (_artifact_key("prompt", attempt), "prompt", materialized_runtime.prompt_path, "text/markdown"),
        (_artifact_key("runtime-spec", attempt), "runtime_spec", materialized_runtime.runtime_spec_path, "application/json"),
        (_artifact_key("codex-output", attempt), "jsonl", materialized_runtime.codex_jsonl_path, "application/x-ndjson"),
        (_artifact_key("codex-stderr", attempt), "log", materialized_runtime.codex_stderr_path, "text/plain"),
    ]
    artifact_keys: list[str] = []
    for key, kind, path, content_type in specs:
        artifact_keys.append(key)
        await register_artifact(
            db_session,
            tenant_id=tenant_id,
            run_id=run_id,
            session_id=session_id,
            runtime_spec_id=runtime_spec_id,
            key=key,
            kind=kind,
            path=str(path),
            content_type=content_type,
            size_bytes=path.stat().st_size if path.exists() else None,
            metadata={},
        )
    try:
        result_content = await environment.read_file("_result.json")
    except Exception:
        return artifact_keys

    result_path = materialized_runtime.artifacts_dir / _artifact_file_name("result", attempt)
    result_path.write_text(result_content, encoding="utf-8")
    result_key = _artifact_key("result", attempt)
    await register_artifact(
        db_session,
        tenant_id=tenant_id,
        run_id=run_id,
        session_id=session_id,
        runtime_spec_id=runtime_spec_id,
        key=result_key,
        kind="json",
        path=str(result_path),
        content_type="application/json",
        size_bytes=result_path.stat().st_size,
        metadata={},
    )
    artifact_keys.append(result_key)
    return artifact_keys


async def load_runtime_profile(
    db_session,
    *,
    tenant_id: str,
    runtime_profile_id: str | None,
) -> dict:
    statement = select(TenantRuntimeProfile).where(
        TenantRuntimeProfile.tenant_id == tenant_id,
        TenantRuntimeProfile.is_active.is_(True),
    )
    if runtime_profile_id:
        statement = statement.where(TenantRuntimeProfile.id == runtime_profile_id)
    else:
        statement = statement.order_by(
            TenantRuntimeProfile.is_default.desc(),
            TenantRuntimeProfile.created_at.desc(),
        )
    result = await db_session.execute(statement)
    profile = result.scalar_one_or_none()
    if profile is None:
        return {
            "id": runtime_profile_id,
            "model": settings.codex_model or DEFAULT_MODEL,
            "skillBundles": [],
            "pluginBundles": [],
            "mcpServers": [],
            "observabilityPolicy": DEFAULT_OBSERVABILITY_POLICY,
        }
    content = dict(profile.content or {})
    content.setdefault("id", str(profile.id))
    content.setdefault("runtimeProfileId", str(profile.id))
    content.setdefault("observabilityPolicy", DEFAULT_OBSERVABILITY_POLICY)
    content.setdefault("model", settings.codex_model or DEFAULT_MODEL)
    content.setdefault("skillBundles", [])
    content.setdefault("pluginBundles", [])
    content.setdefault("mcpServers", [])
    return content


async def _maybe_await(value):
    if inspect.isawaitable(value):
        return await value
    return value


def _artifact_key(base_key: str, attempt: int) -> str:
    if attempt <= 0:
        return base_key
    return f"{base_key}-resume-{attempt}"


def _artifact_file_name(base_key: str, attempt: int) -> str:
    if attempt <= 0:
        return f"{base_key}.json"
    return f"{base_key}-resume-{attempt}.json"

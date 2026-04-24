from __future__ import annotations

import hashlib
import inspect
import json
import shutil
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Awaitable, Callable
from uuid import uuid4

from sqlalchemy import select, update
from sqlalchemy import and_, or_

from src.config import settings
from src.db.models import AgentRun, RuntimeSpec as RuntimeSpecModel, TenantRuntimeBundle, TenantRuntimeProfile
from src.db.session import async_session_factory
from src.environments.types import StreamChunk
from src.observability.artifact_store import register_artifact
from src.observability.event_journal import register_events
from src.runtime.catalog import RuntimeCatalog
from src.runtime.codex_executor import run_codex
from src.runtime.materializer import materialize_runtime
from src.runtime.resolver import DEFAULT_MODEL, DEFAULT_OBSERVABILITY_POLICY, resolve_runtime_spec
from src.services.credential_reader import CredentialReader
from src.sessions.manager import SessionManager
from src.stages.result_collection import detect_outcome, load_result_file


session_mgr = SessionManager()
ChunkPublisher = Callable[[StreamChunk], Awaitable[None]]
RuntimeEventPublisher = Callable[[str, dict], Awaitable[None]]
_WORKFLOW_ARTIFACT_ROOT = Path.home() / ".ticket-to-pr" / "workflow-artifacts"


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
    on_runtime_event: RuntimeEventPublisher | None = None,
) -> Phase1ControlPlaneResult:
    async with async_session_factory() as db_session:
        catalog_roots = _resolve_codex_bundle_catalog_homes(
            settings.codex_bundle_home,
            settings.codex_home_template,
        )
        catalog = RuntimeCatalog.from_codex_homes(catalog_roots)
        return await run_phase1_runtime(
            job_data=payload,
            environment=environment,
            db_session=db_session,
            catalog=catalog,
            prompt=payload["prompt"],
            attempt=int(payload.get("resumeCount") or 0),
            workspace_root=workspace_root,
            on_chunk=on_chunk,
            on_runtime_event=on_runtime_event,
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
    on_runtime_event: RuntimeEventPublisher | None = None,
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

    template_root = _resolve_codex_home_template(settings.codex_home_template)
    owns_workspace_root = workspace_root is None
    local_workspace_root = workspace_root or Path(
        tempfile.mkdtemp(prefix=f"ttpr-phase1-{run_id[:8]}-")
    )

    try:
        resolved_agent_credentials = dict(job_data.get("agentCredentials") or {})
        if not resolved_agent_credentials.get("apiKey"):
            stored_agent_credentials = await CredentialReader.get_credentials(
                "codex",
                tenant_id,
                db_session,
            )
            if stored_agent_credentials:
                resolved_agent_credentials = {
                    **stored_agent_credentials,
                    **resolved_agent_credentials,
                }

        materialized_runtime = await _maybe_await(materialize_runtime(
            spec=runtime_spec,
            workspace_root=local_workspace_root,
            codex_home_template=template_root,
            mcp_server_configs=await _load_runtime_mcp_server_configs(
                db_session,
                tenant_id=tenant_id,
                mcp_servers=runtime_spec.mcp_servers,
            ),
        ))
        result_paths = (
            materialized_runtime.workspace_relative_path(materialized_runtime.result_path),
            "_result.json",
        )
        absolute_result_path = (
            f"{environment.working_dir.rstrip('/')}/{result_paths[0]}"
        )
        prompt_with_result_contract = _with_phase1_result_contract(
            prompt,
            primary_result_path=absolute_result_path,
        )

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
            if on_chunk is not None:
                for chunk in _stream_chunks_for_event(event_name, event_payload):
                    await on_chunk(chunk)
            if on_runtime_event is not None:
                await on_runtime_event(event_name, event_payload)

        execution_result = await run_codex(
            environment=environment,
            materialized_runtime=materialized_runtime,
            prompt=prompt_with_result_contract,
            api_key=resolved_agent_credentials.get("apiKey") or settings.codex_api_key or None,
            resume_session_id=job_data.get("resumeSessionId"),
            on_event=_handle_event,
        )
        outcome = await _maybe_await(detect_outcome(environment, result_paths=result_paths))
        outcome = _refine_failed_outcome_from_codex_execution(
            outcome,
            jsonl_path=execution_result.jsonl_path,
            stderr_path=execution_result.stderr_path,
        )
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
                outcome=outcome,
                result_paths=result_paths,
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
    finally:
        if owns_workspace_root and local_workspace_root.exists():
            shutil.rmtree(local_workspace_root, ignore_errors=True)


def _refine_failed_outcome_from_codex_execution(
    outcome: dict,
    *,
    jsonl_path: Path,
    stderr_path: Path,
) -> dict:
    if outcome.get("outcome") != "failed":
        return outcome

    combined = "\n".join(
        part
        for part in (
            _safe_read_text(jsonl_path),
            _safe_read_text(stderr_path),
        )
        if part
    )
    if not combined:
        return outcome

    if _looks_like_codex_auth_failure(combined):
        return {
            **outcome,
            "error": (
                "Codex authentication failed. Reconnect Codex or configure a valid "
                "OpenAI/Codex API key for the worker, then retry."
            ),
            "classification": "config_issue",
        }

    return outcome


def _safe_read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


def _looks_like_codex_auth_failure(text: str) -> bool:
    lowered = text.lower()
    auth_markers = (
        "401 unauthorized",
        "missing bearer or basic authentication",
        "codex login failed",
        "api key is required",
        "invalid x-api-key",
    )
    return any(marker in lowered for marker in auth_markers)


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
    outcome: dict,
    result_paths: tuple[str, ...],
) -> list[str]:
    specs = [
        (_artifact_key("prompt", attempt), "prompt", materialized_runtime.prompt_path, "text/markdown"),
        (_artifact_key("runtime-spec", attempt), "runtime_spec", materialized_runtime.runtime_spec_path, "application/json"),
        (_artifact_key("codex-output", attempt), "jsonl", materialized_runtime.codex_jsonl_path, "application/x-ndjson"),
        (_artifact_key("codex-stderr", attempt), "log", materialized_runtime.codex_stderr_path, "text/plain"),
    ]
    artifact_keys: list[str] = []
    for key, kind, path, content_type in specs:
        stored_path = _persist_artifact_file(run_id=run_id, artifact_key=key, source_path=path)
        artifact_keys.append(key)
        await register_artifact(
            db_session,
            tenant_id=tenant_id,
            run_id=run_id,
            session_id=session_id,
            runtime_spec_id=runtime_spec_id,
            key=key,
            kind=kind,
            path=str(stored_path),
            content_type=content_type,
            size_bytes=stored_path.stat().st_size if stored_path.exists() else None,
            metadata={},
        )

    outcome_path = materialized_runtime.artifacts_dir / _artifact_file_name("outcome", attempt)
    outcome_path.write_text(json.dumps(outcome, indent=2, sort_keys=True), encoding="utf-8")
    outcome_key = _artifact_key("outcome", attempt)
    stored_outcome_path = _persist_artifact_file(
        run_id=run_id,
        artifact_key=outcome_key,
        source_path=outcome_path,
    )
    await register_artifact(
        db_session,
        tenant_id=tenant_id,
        run_id=run_id,
        session_id=session_id,
        runtime_spec_id=runtime_spec_id,
        key=outcome_key,
        kind="json",
        path=str(stored_outcome_path),
        content_type="application/json",
        size_bytes=stored_outcome_path.stat().st_size if stored_outcome_path.exists() else None,
        metadata={},
    )
    artifact_keys.append(outcome_key)

    _parsed_result, result_content, matched_path = await load_result_file(
        environment,
        result_paths=result_paths,
    )
    if result_content is None:
        return artifact_keys

    result_path = materialized_runtime.artifacts_dir / _artifact_file_name("result", attempt)
    result_path.write_text(result_content, encoding="utf-8")
    result_key = _artifact_key("result", attempt)
    stored_result_path = _persist_artifact_file(
        run_id=run_id,
        artifact_key=result_key,
        source_path=result_path,
    )
    await register_artifact(
        db_session,
        tenant_id=tenant_id,
        run_id=run_id,
        session_id=session_id,
        runtime_spec_id=runtime_spec_id,
        key=result_key,
        kind="json",
        path=str(stored_result_path),
        content_type="application/json",
        size_bytes=stored_result_path.stat().st_size if stored_result_path.exists() else None,
        metadata={"sourcePath": matched_path},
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
            "mcpServers": [],
            "observabilityPolicy": DEFAULT_OBSERVABILITY_POLICY,
        }
    content = dict(profile.content or {})
    content.setdefault("id", str(profile.id))
    content.setdefault("runtimeProfileId", str(profile.id))
    content.setdefault("observabilityPolicy", DEFAULT_OBSERVABILITY_POLICY)
    content.setdefault("model", settings.codex_model or DEFAULT_MODEL)
    content.setdefault("skillBundles", [])
    content.setdefault("mcpServers", [])
    return content


async def _load_runtime_mcp_server_configs(
    db_session,
    *,
    tenant_id: str,
    mcp_servers: list[str],
) -> dict[str, dict]:
    if not mcp_servers:
        return {}

    result = await db_session.execute(
        select(TenantRuntimeBundle).where(
            and_(
                TenantRuntimeBundle.runtime_family == "codex",
                TenantRuntimeBundle.bundle_kind == "mcp_server",
                TenantRuntimeBundle.is_active.is_(True),
                TenantRuntimeBundle.slug.in_(mcp_servers),
                or_(
                    TenantRuntimeBundle.is_shared.is_(True),
                    TenantRuntimeBundle.tenant_id == tenant_id,
                    TenantRuntimeBundle.tenant_id.is_(None),
                ),
            ),
        )
    )
    rows = result.scalars().all()
    row_by_slug = {row.slug: row for row in rows}
    configs: dict[str, dict] = {}

    for slug in mcp_servers:
        row = row_by_slug.get(slug)
        if row is None:
            continue
        configs[slug] = _read_mcp_server_descriptor(Path(row.install_path), slug)

    return configs


def _read_mcp_server_descriptor(path: Path, slug: str) -> dict:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError(f"MCP server descriptor for {slug} must be a JSON object")

    config = payload.get("config")
    if not isinstance(config, dict):
        raise ValueError(f"MCP server descriptor for {slug} is missing a config object")

    return dict(config)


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


def _persist_artifact_file(*, run_id: str, artifact_key: str, source_path: Path) -> Path:
    suffix = "".join(source_path.suffixes)
    target_path = _WORKFLOW_ARTIFACT_ROOT / run_id / f"{artifact_key}{suffix}"
    target_path.parent.mkdir(parents=True, exist_ok=True)
    if source_path.exists():
        shutil.copy2(source_path, target_path)
    return target_path


def _with_phase1_result_contract(prompt: str, *, primary_result_path: str) -> str:
    return (
        f"{prompt}\n\n"
        "## Phase 1 Runtime Result Contract\n"
        f"For this run, write your final JSON outcome to the absolute workspace path `{primary_result_path}`.\n"
        "If you `cd` into a repo subdirectory while investigating, do not reinterpret that path "
        "relative to the repo. Create the parent directories if they do not exist, then write the "
        "JSON there.\n"
        "Also write the same JSON to `_result.json` in your current working directory as a compatibility "
        "fallback, but the phase-1 control plane reads the runtime-managed absolute path first.\n"
    )


def _resolve_codex_home_template(configured_path: str | None) -> Path:
    raw_path = (configured_path or "").strip()
    if raw_path:
        return Path(raw_path).expanduser()
    return Path(__file__).resolve().parents[1] / "runtime" / "codex_home_template"


def _default_codex_bundle_catalog_home() -> Path:
    return Path.home() / ".ticket-to-pr" / "runtime-bundles" / "codex"


def _default_local_codex_catalog_home() -> Path:
    return Path.home() / ".codex"


def _resolve_codex_bundle_catalog_homes(
    bundle_home: str | None,
    configured_path: str | None,
) -> list[Path]:
    roots: list[Path] = []
    managed_root = Path((bundle_home or "").strip()).expanduser() if (bundle_home or "").strip() else _default_codex_bundle_catalog_home()
    roots.append(managed_root)

    raw_path = (configured_path or "").strip()
    if raw_path:
        configured_root = Path(raw_path).expanduser()
        if configured_root not in roots:
            roots.append(configured_root)
    else:
        local_root = _default_local_codex_catalog_home()
        if local_root.exists() and local_root not in roots:
            roots.append(local_root)

    return roots


def _stream_chunks_for_event(event_name: str, event_payload: dict) -> list[StreamChunk]:
    if event_name in {"stdout.line", "stderr.line"}:
        return [
            StreamChunk(
                text=str(event_payload.get("text", "")),
                stream="stderr" if event_name == "stderr.line" else "stdout",
            ),
        ]

    if event_name == "codex.command.started":
        command = str(event_payload.get("command", "")).strip()
        if not command:
            return []
        return [
            StreamChunk(text="[Agent]", stream="stdout"),
            StreamChunk(text=f"  $ {command}", stream="stdout"),
        ]

    if event_name == "result.file.detected":
        path = str(event_payload.get("path", "")).strip()
        detail = f"  result file detected at {path}" if path else "  result file detected"
        return [
            StreamChunk(text="[Agent]", stream="stdout"),
            StreamChunk(text=detail, stream="stdout"),
        ]

    if event_name == "codex.process.terminated_after_result":
        signal = str(event_payload.get("signal", "")).strip() or "TERM"
        return [
            StreamChunk(text="[Agent]", stream="stdout"),
            StreamChunk(text=f"  Codex process terminated after result was written ({signal})", stream="stdout"),
        ]

    item = event_payload.get("item")
    if not isinstance(item, dict):
        return []

    if item.get("type") != "command_execution":
        return []

    command = str(item.get("command", "")).strip()
    if event_name == "item.started" and command:
        return [
            StreamChunk(text="[Bash]", stream="stdout"),
            StreamChunk(text=f"  $ {command}", stream="stdout"),
        ]

    if event_name != "item.completed":
        return []

    output = str(item.get("aggregated_output") or "")
    chunks: list[StreamChunk] = []
    if output:
        for line in output.splitlines():
            chunks.append(StreamChunk(text=f"  {line}", stream="stdout"))
        return chunks

    exit_code = item.get("exit_code")
    status = str(item.get("status") or "")
    if isinstance(exit_code, int) and exit_code != 0:
        return [StreamChunk(text=f"  (exit code {exit_code}: {status or 'failed'})", stream="stdout")]
    return []

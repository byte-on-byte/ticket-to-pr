"""Agent worker that handles agent.execute and agent.resume queue jobs.

This worker runs with long timeouts and low concurrency, as each job
runs a coding agent inside a DevEnvironment (potentially 30-60+ minutes).
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from datetime import datetime, timezone

from bullmq import Queue

from src.coding_agents.environment_agent import EnvironmentCodingAgent
from src.config import settings
from src.db.session import async_session_factory
from src.environments.factory import get_environment
from src.environments.types import EnvironmentBackend, EnvironmentConfig
from src.mcp.lifecycle import MCPLifecycleManager
from src.services.credential_reader import CredentialReader
from src.sessions.manager import SessionManager
from src.stages.result_collection import collect_pr_details, detect_outcome
from src.shared.logger import logger
from src.streaming.progress import ProgressPublisher
from src.streaming.publisher import StreamPublisher
from src.workflows.control_plane import execute_phase1_control_plane, update_agent_run


session_mgr = SessionManager()

CONFIG_REQUEST_HINTS = (
    "config",
    "configuration",
    "setup",
    "credential",
    "credentials",
    "token",
    "oauth",
    "webhook",
    "permission",
    "permissions",
    "install",
    "installation",
    "integration",
    "runtime profile",
    "runtime",
    "environment",
    "e2b",
    "ssh",
    "codex",
    "github app",
    "slack app",
    "google chat",
    "tenant",
    "api key",
)


def _is_phase1_codex_path(data: dict) -> bool:
    return (
        settings.enable_phase1_runtime_v2
        and data.get("agentBackend") == "codex"
        and bool(data.get("runId"))
    )


def _resolve_phase1_resume_run_id(data: dict, agent_session) -> str | None:
    if data.get("runId"):
        return data["runId"]
    session_result = getattr(agent_session, "result", None)
    if isinstance(session_result, dict):
        return session_result.get("runId")
    return None


def _build_repo_selection_resume_ticket(
    original_ticket: dict,
    pending_question: str | None,
    user_answer: str,
) -> dict:
    updated_ticket = dict(original_ticket or {})
    timestamp = datetime.now(timezone.utc).isoformat()
    thread = list(updated_ticket.get("thread") or [])

    if pending_question:
        thread.append(
            {
                "author": "ticket-to-pr",
                "body": pending_question,
                "timestamp": timestamp,
            }
        )

    thread.append(
        {
            "author": "user",
            "body": user_answer,
            "timestamp": timestamp,
        }
    )

    first_line = next(
        (line.strip() for line in user_answer.splitlines() if line.strip()),
        "",
    )
    if first_line:
        updated_ticket["title"] = first_line[:200]

    updated_ticket["description"] = user_answer
    updated_ticket["thread"] = thread
    return updated_ticket


def _build_phase1_payload(
    queue_payload: dict,
    *,
    agent_credentials: dict,
    environment_config: dict | None,
) -> dict:
    merged_environment_config = dict(queue_payload.get("environmentConfig") or {})
    if environment_config:
        merged_environment_config = {
            **(environment_config.get("config") or {}),
            **(queue_payload.get("environmentMetadata") or {}),
        }

    return {
        **queue_payload,
        "agentCredentials": dict(agent_credentials or {}),
        "environmentConfig": merged_environment_config,
    }


async def _load_runtime_materials(data: dict, session_id: str):
    async with async_session_factory() as db_session:
        persisted_session = await session_mgr.get(db_session, session_id)
        if not persisted_session:
            raise RuntimeError(f"Agent session {session_id} was not found")

        if str(persisted_session.ticket_id) != str(data.get("ticketId")):
            raise RuntimeError("Queue payload ticketId does not match persisted agent session")

        if persisted_session.tenant_id != data.get("tenantId"):
            raise RuntimeError("Queue payload tenantId does not match persisted agent session")

        agent_credentials = {}
        agent_backend = data.get("agentBackend")
        if agent_backend:
            agent_credentials = (
                await CredentialReader.get_credentials(
                    agent_backend,
                    persisted_session.tenant_id,
                    db_session,
                )
                or data.get("agentCredentials", {})
            )

        environment_config_id = (
            data.get("environmentConfigId")
            or (
                str(persisted_session.environment_config_id)
                if persisted_session.environment_config_id
                else ""
            )
        )
        environment_config = None
        if environment_config_id:
            environment_config = await CredentialReader.get_environment_config_by_id(
                environment_config_id,
                db_session,
            )

        return persisted_session, agent_credentials, environment_config


async def process_agent_execute(job, token):
    """Process an agent.execute job — run the coding agent in the environment."""
    data = job.data
    session_id = data["sessionId"]
    log = logger.bind(job_id=job.id, session_id=session_id)
    log.info("Agent execute job started")
    _job_started_at = datetime.now(timezone.utc)

    environment = None
    mcp_manager = None
    stream_pub = None
    progress_pub = None

    try:
        progress_pub = ProgressPublisher(data.get("ticketId", ""))
        await progress_pub.connect()

        persisted_session, agent_credentials, environment_record = await _load_runtime_materials(
            data,
            session_id,
        )

        if (
            _is_phase1_codex_path(data)
            and not (agent_credentials.get("apiKey") or settings.codex_api_key)
        ):
            raise RuntimeError(
                "Codex credentials are not available to the orchestrator. "
                "Reconnect Codex or configure a valid OpenAI/Codex API key for the worker."
            )

        # Reconnect to the provisioned environment
        # Merge metadata (contains sandbox_id, host info, etc.) into config
        base_environment_config = (
            environment_record["config"]
            if environment_record
            else data.get("environmentConfig", {})
        )
        config_with_meta = {**base_environment_config, **data.get("environmentMetadata", {})}
        env_config = EnvironmentConfig(
            backend=EnvironmentBackend(
                environment_record["backend"]
                if environment_record
                else data["environmentBackend"]
            ),
            config=config_with_meta,
            tenant_id=persisted_session.tenant_id,
            name=environment_record["name"] if environment_record else "",
            config_id=environment_record["id"] if environment_record else data.get("environmentConfigId", ""),
        )
        environment = get_environment(env_config)
        await environment.reconnect(data["environmentId"])

        # Update session status
        async with async_session_factory() as db_session:
            await session_mgr.update_status(
                db_session,
                session_id,
                "running",
                prompt=data.get("prompt"),
            )
            await db_session.commit()

        # Set up streaming publishers
        stream_pub = StreamPublisher(session_id)
        await stream_pub.connect()

        # Set up MCP (browser tools) if Node.js is available
        mcp_manager = MCPLifecycleManager(environment)
        mcp_config_path = await mcp_manager.setup()

        # Phase 4: Run investigation agent if warranted
        investigation_findings = None
        if settings.enable_investigation:
            try:
                from src.services.investigation import should_investigate, run_investigation

                if should_investigate(
                    data.get("classification", "unknown"),
                    description=data.get("ticketDescription", ""),
                ):
                    log.info("Running investigation agent before coding")
                    if progress_pub:
                        await progress_pub.publish_agent_start(
                            session_id=session_id,
                            backend=data.get("agentBackend"),
                            phase="investigation",
                        )
                    async def _publish_investigation_chunk(chunk) -> None:
                        if stream_pub:
                            await stream_pub.publish_chunk(chunk)
                        if progress_pub:
                            await progress_pub.publish_chunk(chunk, session_id=session_id)
                    async with async_session_factory() as db_session:
                        await session_mgr.update_status(
                            db_session, session_id, "running",
                            agent_phase="investigation",
                        )
                        await db_session.commit()

                    investigation_findings = await run_investigation(
                        environment,
                        backend_id=data["agentBackend"],
                        credentials=agent_credentials,
                        title=data.get("ticketTitle", ""),
                        description=data.get("ticketDescription", ""),
                        mcp_config_path=mcp_config_path,
                        on_chunk=_publish_investigation_chunk,
                    )

                    # Store investigation results on session
                    if investigation_findings:
                        async with async_session_factory() as db_session:
                            await session_mgr.update_status(
                                db_session, session_id, "running",
                                agent_phase="coding",
                                investigation_result=investigation_findings,
                            )
                            await db_session.commit()
                        if progress_pub:
                            await progress_pub.publish_agent_phase("coding")

                    # Inject investigation findings into the prompt
                    if investigation_findings:
                        from src.services.investigation import render_investigation_section
                        inv_section = render_investigation_section(investigation_findings)
                        # Replace the empty investigation_section placeholder
                        data["prompt"] = data["prompt"].replace(
                            "\n\n\n## Outcome Instructions",
                            f"\n{inv_section}\n\n## Outcome Instructions",
                        )

                    # Clean up investigation artifacts
                    try:
                        await environment.run_command("rm -f _investigation.json _investigation_prompt.md")
                    except Exception:
                        pass
            except Exception as e:
                log.warning("Investigation phase failed, proceeding to coding", error=str(e))

        # Ensure agent CLI is available in the environment
        await _ensure_agent_cli(environment, data["agentBackend"], log)

        async with async_session_factory() as db_session:
            await session_mgr.update_status(
                db_session,
                session_id,
                "running",
                prompt=data.get("prompt"),
            )
            await db_session.commit()

        # Start heartbeat loop
        heartbeat_task = asyncio.create_task(
            _heartbeat_loop(session_id, environment)
        )
        _exec_start = time.monotonic()
        if progress_pub:
            await progress_pub.publish_stage_start("execution")
            await progress_pub.publish_agent_start(
                session_id=session_id,
                backend=data.get("agentBackend"),
                phase="coding",
            )

        parsed_meta = {}
        phase1_result = None
        try:
            async def _publish_both(chunk) -> None:
                if stream_pub:
                    await stream_pub.publish_chunk(chunk)
                if progress_pub:
                    await progress_pub.publish_chunk(chunk, session_id=session_id)

            async def _publish_phase1_event(event_name: str, event_payload: dict) -> None:
                if progress_pub:
                    await progress_pub.publish_runtime_event(
                        event_name,
                        event_payload,
                        session_id=session_id,
                    )

            if _is_phase1_codex_path(data):
                phase1_result = await execute_phase1_control_plane(
                    payload=_build_phase1_payload(
                        data,
                        agent_credentials=agent_credentials,
                        environment_config=environment_record,
                    ),
                    environment=environment,
                    on_chunk=_publish_both,
                    on_runtime_event=_publish_phase1_event,
                )
                outcome = phase1_result.outcome
            else:
                agent = EnvironmentCodingAgent(
                    backend_id=data["agentBackend"],
                    environment=environment,
                    credentials=agent_credentials,
                    repo_profiles=data.get("repoProfiles", {}),
                    mcp_config_path=mcp_config_path,
                    tenant_environment_profiles=data.get("tenantEnvironmentProfiles", {}),
                )
                result = await agent.run(
                    data["prompt"],
                    environment.working_dir,
                    on_chunk=_publish_both,
                )
                if result:
                    log.debug("Agent raw output (first 2000 chars)", output=result.output[:2000])
                    # Parse structured output from Claude Code (--output-format json)
                    parsed_meta = _parse_agent_output(
                        result.output,
                        data["agentBackend"],
                        log,
                        stream_meta=result.metadata,
                    )
                outcome = await detect_outcome(environment)
        except Exception as e:
            log.error("Agent execution failed", error=str(e))
            result = None
            outcome = {"outcome": "failed", "error": str(e)}

        # Stop heartbeat
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except asyncio.CancelledError:
            pass

        if not _is_phase1_codex_path(data):
            mcp_servers = ["playwright"] if mcp_config_path else None
            await _store_session_metadata(session_id, parsed_meta, mcp_servers)
        outcome_type = outcome.get("outcome", "failed")
        _exec_elapsed = time.monotonic() - _exec_start
        if progress_pub:
            await progress_pub.publish_agent_complete(outcome_type, session_id=session_id)
            await progress_pub.publish_stage_complete("execution", _exec_elapsed, {
                "outcome": outcome_type,
                "backend": data.get("agentBackend"),
            })

        log.info("Agent outcome detected", outcome=outcome_type)

        # Result stage: PR creation, notifications, etc.
        _result_start = time.monotonic()
        if progress_pub:
            await progress_pub.publish_stage_start("result")

        # Build result payload for agent.result queue
        result_data = dict(data)
        if phase1_result is not None:
            result_data.update({
                "runtimeProfileId": phase1_result.runtime_profile_id,
                "runtimeSpecId": phase1_result.runtime_spec_id,
                "artifactKeys": phase1_result.artifact_keys,
                "eventStats": phase1_result.event_stats,
            })
        result_payload = _build_result_payload(result_data, outcome, started_at=_job_started_at)

        if outcome_type == "pr_created":
            # Use prUrls from _result.json if the agent provided them
            agent_pr_urls = outcome.get("prUrls", {})
            agent_pr_url = outcome.get("prUrl")

            # Collect additional PR details (commits, files changed)
            pr_details = await collect_pr_details(
                environment,
                data.get("targetRepos", []),
                data.get("branchName", ""),
            )

            # Prefer agent-provided prUrls, fall back to collect_pr_details
            final_pr_urls = agent_pr_urls or pr_details.get("prUrls", {})
            final_pr_url = agent_pr_url or _first_value(final_pr_urls)

            result_payload.update({
                "agentCreatedPr": True,
                "prUrl": final_pr_url,
                "prUrls": final_pr_urls,
                "prNumbers": pr_details.get("prNumbers"),
                "branchName": data.get("branchName"),
                "commits": pr_details.get("commits"),
                "filesChangedSummary": pr_details.get("filesChangedSummary"),
            })

            async with async_session_factory() as db_session:
                await session_mgr.set_result(db_session, session_id, result_payload)
                await db_session.commit()

        elif outcome_type in ("resolved", "answered"):
            result_payload["response"] = outcome.get("response", "")

            async with async_session_factory() as db_session:
                await session_mgr.set_result(db_session, session_id, result_payload)
                await db_session.commit()

        elif outcome_type == "needs_input":
            question = outcome.get("question", "")
            result_payload["question"] = question
            result_payload["sessionId"] = session_id

            async with async_session_factory() as db_session:
                await session_mgr.update_status(
                    db_session,
                    session_id,
                    "awaiting_input",
                    result=_build_resume_state(result_payload),
                )
                await session_mgr.set_awaiting_input(db_session, session_id, question)
                await db_session.commit()

            # Do NOT cleanup environment — keep it alive for resume
            environment = None  # Prevent cleanup in finally block

        else:
            # Failed
            error_msg = outcome.get("error", "Agent did not produce a valid outcome")
            async with async_session_factory() as db_session:
                await session_mgr.set_error(db_session, session_id, error_msg)
                await db_session.commit()

        # Phase 4: Store agent memory after successful outcomes
        if settings.enable_agent_memory and outcome_type in ("pr_created", "resolved", "answered"):
            try:
                await _store_agent_memory(data, outcome, result_payload, session_id, log)
            except Exception as e:
                log.warning("Failed to store agent memory", error=str(e))

        # Publish to agent.result queue
        await _publish_result(result_payload)
        if data.get("runId"):
            async with async_session_factory() as db_session:
                await update_agent_run(
                    db_session,
                    run_id=data["runId"],
                    **_build_agent_run_update_kwargs(
                        result_payload,
                        completed_at=datetime.now(timezone.utc),
                    ),
                )
                await db_session.commit()

        _result_elapsed = time.monotonic() - _result_start
        if progress_pub:
            await progress_pub.publish_stage_complete("result", _result_elapsed, {
                "outcome": outcome_type,
            })
            # Store final pipeline summary with all stages (pre-coding + execution + result)
            await _store_pipeline_summary(
                session_id,
                progress_pub.build_summary(),
                pre_coding_stages=data.get("preCodingStages"),
            )

        log.info("Agent execute job completed", outcome=outcome_type)
        return result_payload

    except Exception as e:
        log.error("Agent execute job failed", error=str(e))

        # Record failure
        try:
            async with async_session_factory() as db_session:
                await session_mgr.set_error(db_session, session_id, str(e))
                await db_session.commit()
        except Exception:
            pass

        # Publish failure result
        _completed = datetime.now(timezone.utc)
        failure_payload = {
            "ticketId": data.get("ticketId", ""),
            "tenantId": data.get("tenantId", ""),
            "runId": data.get("runId"),
            "status": "failed",
            "classification": data.get("classification", "unknown"),
            "failureReason": str(e),
            "replyMetadata": data.get("replyMetadata"),
            "sessionId": session_id,
            "durationSeconds": round((_completed - _job_started_at).total_seconds()),
            "startedAt": _job_started_at.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
            "completedAt": _completed.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        }
        await _publish_result(failure_payload)
        if data.get("runId"):
            try:
                async with async_session_factory() as db_session:
                    await update_agent_run(
                        db_session,
                        run_id=data["runId"],
                        status="failed",
                        error_message=str(e),
                        completed_at=_completed,
                        duration_seconds=failure_payload["durationSeconds"],
                    )
                    await db_session.commit()
            except Exception:
                pass
        raise

    finally:
        if progress_pub:
            try:
                await progress_pub.publish_done()
            except Exception:
                pass
            try:
                await progress_pub.close()
            except Exception:
                pass
        # Cleanup streaming
        if stream_pub:
            try:
                await stream_pub.publish_done()
            except Exception:
                pass
            try:
                await stream_pub.close()
            except Exception:
                pass
        # Cleanup MCP
        if mcp_manager:
            try:
                await mcp_manager.cleanup()
            except Exception:
                pass
        # Cleanup environment (unless awaiting_input)
        if environment:
            try:
                await environment.cleanup()
            except Exception as e:
                log.warning("Failed to cleanup environment", error=str(e))


async def process_agent_resume(job, token):
    """Process an agent.resume job — resume a paused agent with user's answer."""
    data = job.data
    session_id = data["sessionId"]
    user_answer = data["userAnswer"]
    log = logger.bind(job_id=job.id, session_id=session_id)
    log.info("Agent resume job started")
    _resume_started_at = datetime.now(timezone.utc)

    environment = None
    mcp_manager = None
    claude_session_id = None
    stream_pub = None
    progress_pub = None

    try:
        progress_pub = ProgressPublisher(data.get("ticketId", ""))
        await progress_pub.connect()

        # Load session to get environment details and claude_session_id
        async with async_session_factory() as db_session:
            agent_session = await session_mgr.get(db_session, session_id)
            if not agent_session:
                raise RuntimeError(f"Session not found: {session_id}")
            if agent_session.status != "awaiting_input":
                raise RuntimeError(f"Session not in awaiting_input state: {agent_session.status}")

            # Check resume count limit
            if agent_session.resume_count >= settings.max_resume_count:
                raise RuntimeError(f"Max resume count ({settings.max_resume_count}) exceeded")

            # Handle repo_selection resumes — re-enqueue with user's hint
            if agent_session.agent_phase == "repo_selection":
                resume_data = agent_session.result or {}
                original_ticket = resume_data.get("originalTicket", {})
                follow_up_ctx = resume_data.get("followUpContext")
                updated_ticket = _build_repo_selection_resume_ticket(
                    original_ticket,
                    agent_session.pending_question,
                    user_answer,
                )

                # Mark session as completed
                await session_mgr.update_status(db_session, session_id, "completed")
                await db_session.commit()

                # Re-enqueue ticket with user's answer as a hint for the LLM
                ticket_queue = Queue(
                    "ticket.created",
                    {"connection": {"host": settings.redis_host, "port": settings.redis_port}},
                )
                await ticket_queue.add("ticket", {
                    "ticket": updated_ticket,
                    "tenantId": resume_data.get("tenantId", data.get("tenantId", "")),
                    "followUpContext": follow_up_ctx,
                    "repoSelectionHint": user_answer,
                })
                await ticket_queue.close()

                log.info(
                    "Repo selection resume — re-enqueued with user hint",
                    user_hint=user_answer[:200],
                )
                return {"status": "re_enqueued", "userHint": user_answer}

            resume_state = agent_session.result or {}
            run_id = _resolve_phase1_resume_run_id(data, agent_session)
            if data.get("agentBackend") == "codex" and resume_state.get("phase1Runtime"):
                claude_session_id = agent_session.codex_thread_id or agent_session.claude_session_id
            else:
                claude_session_id = agent_session.claude_session_id

            await session_mgr.increment_resume(db_session, session_id)
            await db_session.commit()

        persisted_session, agent_credentials, environment_record = await _load_runtime_materials(
            data,
            session_id,
        )

        # Reconnect to the same environment
        # Merge metadata (contains sandbox_id, host info, etc.) into config
        base_environment_config = (
            environment_record["config"]
            if environment_record
            else data.get("environmentConfig", {})
        )
        config_with_meta = {**base_environment_config, **data.get("environmentMetadata", {})}
        env_config = EnvironmentConfig(
            backend=EnvironmentBackend(
                environment_record["backend"]
                if environment_record
                else data["environmentBackend"]
            ),
            config=config_with_meta,
            tenant_id=persisted_session.tenant_id,
            name=environment_record["name"] if environment_record else "",
            config_id=environment_record["id"] if environment_record else data.get("environmentConfigId", ""),
        )
        environment = get_environment(env_config)
        await environment.reconnect(data["environmentId"])

        # Write user's answer to file
        await environment.write_file("_answer.md", user_answer)

        # Build resume prompt
        resume_prompt = (
            "The user responded to your question. "
            "Their answer is in `_answer.md`. "
            "Read it and continue from where you left off. "
            "Remember to write _result.json when you're done."
        )

        async with async_session_factory() as db_session:
            await session_mgr.update_status(
                db_session,
                session_id,
                "running",
                prompt=resume_prompt,
            )
            await db_session.commit()

        # Set up MCP (browser tools) if Node.js is available
        mcp_manager = MCPLifecycleManager(environment)
        mcp_config_path = await mcp_manager.setup()

        # Start heartbeat
        heartbeat_task = asyncio.create_task(
            _heartbeat_loop(session_id, environment)
        )

        # Set up streaming publisher
        stream_pub = StreamPublisher(session_id)
        await stream_pub.connect()
        _exec_start = time.monotonic()
        if progress_pub:
            await progress_pub.publish_stage_start("execution")
            await progress_pub.publish_agent_start(
                session_id=session_id,
                backend=data.get("agentBackend"),
                phase="coding",
            )

        parsed_meta = {}
        phase1_result = None
        try:
            async def _publish_both(chunk) -> None:
                if stream_pub:
                    await stream_pub.publish_chunk(chunk)
                if progress_pub:
                    await progress_pub.publish_chunk(chunk, session_id=session_id)

            async def _publish_phase1_event(event_name: str, event_payload: dict) -> None:
                if progress_pub:
                    await progress_pub.publish_runtime_event(
                        event_name,
                        event_payload,
                        session_id=session_id,
                    )

            if (
                settings.enable_phase1_runtime_v2
                and data.get("agentBackend") == "codex"
                and run_id
            ):
                phase1_result = await execute_phase1_control_plane(
                    payload=_build_phase1_payload(
                        {
                            **data,
                            "runId": run_id,
                            "lastEventSequence": agent_session.last_event_sequence,
                            "resumeCount": agent_session.resume_count + 1,
                            "resumeSessionId": claude_session_id,
                            "prompt": resume_prompt,
                        },
                        agent_credentials=agent_credentials,
                        environment_config=environment_record,
                    ),
                    environment=environment,
                    on_chunk=_publish_both,
                    on_runtime_event=_publish_phase1_event,
                )
                outcome = phase1_result.outcome
            else:
                agent = EnvironmentCodingAgent(
                    backend_id=data["agentBackend"],
                    environment=environment,
                    credentials=agent_credentials,
                    repo_profiles=data.get("repoProfiles", {}),
                    mcp_config_path=mcp_config_path,
                    resume_session_id=claude_session_id,
                )

                result = await agent.run(
                    resume_prompt,
                    environment.working_dir,
                    on_chunk=_publish_both,
                )
                if result:
                    log.debug("Agent resume output (first 2000 chars)", output=result.output[:2000])
                    parsed_meta = _parse_agent_output(result.output, data["agentBackend"], log, stream_meta=result.metadata)
                outcome = await detect_outcome(environment)
        except Exception as e:
            log.error("Agent resume execution failed", error=str(e))
            outcome = {"outcome": "failed", "error": str(e)}

        # Stop heartbeat
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except asyncio.CancelledError:
            pass

        # Store observability metadata
        if phase1_result is None:
            mcp_servers = ["playwright"] if mcp_config_path else None
            await _store_session_metadata(session_id, parsed_meta, mcp_servers)

        outcome_type = outcome.get("outcome", "failed")
        _exec_elapsed = time.monotonic() - _exec_start
        if progress_pub:
            await progress_pub.publish_agent_complete(outcome_type, session_id=session_id)
            await progress_pub.publish_stage_complete("execution", _exec_elapsed, {
                "outcome": outcome_type,
                "backend": data.get("agentBackend"),
            })

        log.info("Agent resume outcome detected", outcome=outcome_type)

        _result_start = time.monotonic()
        if progress_pub:
            await progress_pub.publish_stage_start("result")

        result_data = dict(data)
        if run_id:
            result_data["runId"] = run_id
        if isinstance(resume_state, dict):
            for key in ("runId", "runtimeProfileId", "runtimeSpecId", "artifactKeys", "eventStats"):
                if resume_state.get(key) is not None:
                    result_data[key] = resume_state[key]
        if phase1_result is not None:
            result_data.update({
                "runtimeProfileId": phase1_result.runtime_profile_id,
                "runtimeSpecId": phase1_result.runtime_spec_id,
                "artifactKeys": phase1_result.artifact_keys,
                "eventStats": phase1_result.event_stats,
            })
        result_payload = _build_result_payload(result_data, outcome, started_at=_resume_started_at)

        if outcome_type == "pr_created":
            agent_pr_urls = outcome.get("prUrls", {})
            agent_pr_url = outcome.get("prUrl")

            pr_details = await collect_pr_details(
                environment,
                data.get("targetRepos", []),
                data.get("branchName", ""),
            )

            final_pr_urls = agent_pr_urls or pr_details.get("prUrls", {})
            final_pr_url = agent_pr_url or _first_value(final_pr_urls)

            result_payload.update({
                "agentCreatedPr": True,
                "prUrl": final_pr_url,
                "prUrls": final_pr_urls,
                "prNumbers": pr_details.get("prNumbers"),
                "branchName": data.get("branchName"),
                "commits": pr_details.get("commits"),
                "filesChangedSummary": pr_details.get("filesChangedSummary"),
            })
            async with async_session_factory() as db_session:
                await session_mgr.set_result(db_session, session_id, result_payload)
                await db_session.commit()

        elif outcome_type in ("resolved", "answered"):
            result_payload["response"] = outcome.get("response", "")
            async with async_session_factory() as db_session:
                await session_mgr.set_result(db_session, session_id, result_payload)
                await db_session.commit()

        elif outcome_type == "needs_input":
            question = outcome.get("question", "")
            result_payload["question"] = question
            result_payload["sessionId"] = session_id
            async with async_session_factory() as db_session:
                await session_mgr.update_status(
                    db_session,
                    session_id,
                    "awaiting_input",
                    result=_build_resume_state(result_payload),
                )
                await session_mgr.set_awaiting_input(db_session, session_id, question)
                await db_session.commit()
            environment = None  # Keep alive

        else:
            error_msg = outcome.get("error", "Resume did not produce a valid outcome")
            async with async_session_factory() as db_session:
                await session_mgr.set_error(db_session, session_id, error_msg)
                await db_session.commit()

        await _publish_result(result_payload)
        if result_payload.get("runId"):
            async with async_session_factory() as db_session:
                await update_agent_run(
                    db_session,
                    run_id=result_payload["runId"],
                    **_build_agent_run_update_kwargs(
                        result_payload,
                        completed_at=datetime.now(timezone.utc),
                    ),
                )
                await db_session.commit()

        _result_elapsed = time.monotonic() - _result_start
        if progress_pub:
            await progress_pub.publish_stage_complete("result", _result_elapsed, {
                "outcome": outcome_type,
            })
            await _store_pipeline_summary(
                session_id,
                progress_pub.build_summary(),
                pre_coding_stages=data.get("preCodingStages"),
            )

        log.info("Agent resume job completed", outcome=outcome_type)
        return result_payload

    except Exception as e:
        log.error("Agent resume job failed", error=str(e))
        try:
            async with async_session_factory() as db_session:
                await session_mgr.set_error(db_session, session_id, str(e))
                await db_session.commit()
        except Exception:
            pass

        _completed = datetime.now(timezone.utc)
        failure_payload = {
            "ticketId": data.get("ticketId", ""),
            "tenantId": data.get("tenantId", ""),
            "runId": (agent_session.result or {}).get("runId") if "agent_session" in locals() else data.get("runId"),
            "status": "failed",
            "failureReason": str(e),
            "replyMetadata": data.get("replyMetadata"),
            "sessionId": session_id,
            "durationSeconds": round((_completed - _resume_started_at).total_seconds()),
            "startedAt": _resume_started_at.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
            "completedAt": _completed.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        }
        await _publish_result(failure_payload)
        raise

    finally:
        if progress_pub:
            try:
                await progress_pub.publish_done()
            except Exception:
                pass
            try:
                await progress_pub.close()
            except Exception:
                pass
        # Cleanup streaming
        if stream_pub:
            try:
                await stream_pub.publish_done()
            except Exception:
                pass
            try:
                await stream_pub.close()
            except Exception:
                pass
        # Cleanup MCP
        if mcp_manager:
            try:
                await mcp_manager.cleanup()
            except Exception:
                pass
        if environment:
            try:
                await environment.cleanup()
            except Exception as e:
                log.warning("Failed to cleanup environment", error=str(e))


def _parse_agent_output(raw_output: str, backend_id: str, log, *, stream_meta: dict | None = None) -> dict:
    """Parse structured output from coding agent backends.

    With --output-format stream-json, the output is NDJSON (one JSON object
    per line). The StreamJsonParser captures metadata from the result event
    during streaming — if available, we use that directly. Otherwise, we
    scan the NDJSON for the result line.

    Falls back to parsing the whole output as a single JSON blob for
    backwards compatibility with --output-format json.

    Returns parsed metadata dict (empty if not parseable).
    """
    if backend_id not in ("claude", "claude_code"):
        return {}

    # Prefer pre-parsed metadata from StreamJsonParser
    if stream_meta and stream_meta.get("session_id"):
        log.info(
            "Using stream-parsed Claude Code metadata",
            claude_session_id=stream_meta.get("session_id"),
            num_turns=stream_meta.get("num_turns"),
            cost_usd=stream_meta.get("cost_usd") or stream_meta.get("total_cost_usd"),
        )
        return stream_meta

    # Try NDJSON: scan lines for the result event
    for line in raw_output.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
            if isinstance(event, dict) and event.get("type") == "result":
                session_id = event.get("session_id", "")
                num_turns = event.get("num_turns", 0)
                cost = event.get("cost_usd", 0) or event.get("total_cost_usd", 0)
                log.info(
                    "Parsed Claude Code stream-json result event",
                    claude_session_id=session_id,
                    num_turns=num_turns,
                    cost_usd=cost,
                )
                return event
        except (json.JSONDecodeError, TypeError):
            continue

    # Fallback: try parsing entire output as single JSON (legacy --output-format json)
    try:
        output_data = json.loads(raw_output)
        session_id = output_data.get("session_id", "")
        num_turns = output_data.get("num_turns", 0)
        cost = output_data.get("cost_usd", 0)
        log.info(
            "Parsed Claude Code JSON output (legacy)",
            claude_session_id=session_id,
            num_turns=num_turns,
            cost_usd=cost,
        )
        return output_data
    except (json.JSONDecodeError, TypeError):
        log.debug("Agent output is not JSON, treating as raw text")
        return {}


async def _store_session_metadata(
    session_id: str,
    parsed_meta: dict,
    mcp_servers: list[str] | None,
) -> None:
    """Store observability metadata from parsed agent output."""
    if not parsed_meta and not mcp_servers:
        return

    try:
        async with async_session_factory() as db_session:
            await session_mgr.store_metadata(
                db_session,
                session_id,
                token_usage=parsed_meta.get("token_usage"),
                turns_completed=parsed_meta.get("num_turns"),
                cost_usd=parsed_meta.get("cost_usd"),
                llm_model=parsed_meta.get("model"),
                claude_session_id=parsed_meta.get("session_id"),
                mcp_servers_loaded=mcp_servers,
            )
            await db_session.commit()
    except Exception as e:
        logger.warning("Failed to store session metadata", session_id=session_id, error=str(e))


def _merge_pipeline_summary(
    existing: dict | None,
    new_summary: dict,
    pre_coding_stages: list | None = None,
) -> dict:
    """Merge pre-coding summary with execute/resume agent summary.

    Combines stages from all sources by name, deduplicating so each stage
    appears once. Priority: new_summary stages > existing DB > payload fallback.
    """
    merged = dict(existing) if existing else dict(new_summary)

    # Collect all stages by name, later sources overwrite earlier ones
    stages_by_name: dict[str, dict] = {}
    stage_order: list[str] = []

    # 1) payload fallback (lowest priority)
    if isinstance(pre_coding_stages, list):
        for s in pre_coding_stages:
            if isinstance(s, dict) and s.get("name"):
                name = s["name"]
                stages_by_name[name] = s
                if name not in stage_order:
                    stage_order.append(name)

    # 2) existing DB stages
    existing_stages = existing.get("stages", []) if isinstance(existing, dict) else []
    if isinstance(existing_stages, list):
        for s in existing_stages:
            if isinstance(s, dict) and s.get("name"):
                name = s["name"]
                stages_by_name[name] = s
                if name not in stage_order:
                    stage_order.append(name)

    # 3) new summary stages (highest priority — freshest data)
    new_stages = new_summary.get("stages", [])
    if isinstance(new_stages, list):
        for s in new_stages:
            if isinstance(s, dict) and s.get("name"):
                name = s["name"]
                stages_by_name[name] = s
                if name not in stage_order:
                    stage_order.append(name)

    merged["stages"] = [stages_by_name[n] for n in stage_order]

    # Always take freshest agent section from execute/resume.
    merged["agent"] = new_summary.get("agent")
    merged["total_duration_ms"] = new_summary.get("total_duration_ms")
    merged["generated_at"] = new_summary.get("generated_at")
    return merged


async def _store_pipeline_summary(
    session_id: str,
    summary: dict,
    pre_coding_stages: list | None = None,
) -> None:
    """Persist merged pipeline summary onto the session record."""
    try:
        async with async_session_factory() as db_session:
            existing = await session_mgr.get(db_session, session_id)
            merged = _merge_pipeline_summary(
                existing.pipeline_summary if existing else None,
                summary,
                pre_coding_stages=pre_coding_stages,
            )
            await session_mgr.set_pipeline_summary(db_session, session_id, merged)
            await db_session.commit()
    except Exception as e:
        logger.warning("Failed to store pipeline summary", session_id=session_id, error=str(e))


def _build_result_payload(data: dict, outcome: dict, *, started_at: datetime | None = None) -> dict:
    """Build the result payload from job data and detected outcome."""
    outcome = _normalize_outcome_for_request(data, outcome)
    outcome_type = outcome.get("outcome", "failed")
    completed_at = datetime.now(timezone.utc)

    duration_seconds = 0
    if started_at:
        duration_seconds = round((completed_at - started_at).total_seconds())

    status_map = {
        "pr_created": "pr_created",
        "resolved": "resolved",
        "answered": "answered",
        "needs_input": "needs_input",
        "failed": "failed",
    }

    return {
        "ticketId": data.get("ticketId", ""),
        "tenantId": data.get("tenantId", ""),
        "sessionId": data.get("sessionId"),
        "runId": data.get("runId"),
        "runtimeProfileId": data.get("runtimeProfileId"),
        "runtimeSpecId": data.get("runtimeSpecId"),
        "artifactKeys": data.get("artifactKeys"),
        "eventStats": data.get("eventStats"),
        "status": status_map.get(outcome_type, "failed"),
        "classification": outcome.get("classification", data.get("classification", "unknown")),
        "classificationConfidence": outcome.get("classificationConfidence", data.get("classificationConfidence", 0)),
        "replyMetadata": data.get("replyMetadata"),
        "targetRepos": data.get("targetRepos"),
        "branchName": data.get("branchName"),
        "isFollowUp": data.get("isFollowUp", False),
        "previousPrUrl": data.get("previousPrUrl"),
        "previousPrNumber": data.get("previousPrNumber"),
        "durationSeconds": duration_seconds,
        "startedAt": started_at.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z" if started_at else None,
        "completedAt": completed_at.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        "failureReason": outcome.get("error") if outcome_type == "failed" else None,
    }


def _looks_like_config_request(data: dict) -> bool:
    title = str(data.get("ticketTitle", "") or "")
    description = str(data.get("ticketDescription", "") or "")
    combined = f"{title}\n{description}".lower()
    return any(hint in combined for hint in CONFIG_REQUEST_HINTS)


def _normalize_outcome_for_request(data: dict, outcome: dict) -> dict:
    normalized = dict(outcome)
    outcome_type = normalized.get("outcome", "failed")
    classification = normalized.get("classification", data.get("classification", "unknown"))

    response = normalized.get("response")
    if outcome_type in ("resolved", "answered") and isinstance(response, str):
        normalized["response"] = _normalize_direct_response_markdown(response)

    if outcome_type == "resolved" and not _looks_like_config_request(data):
        normalized["outcome"] = "answered"
        if classification == "config_issue":
            normalized["classification"] = "unknown"
        return normalized

    if outcome_type == "answered" and classification == "config_issue" and not _looks_like_config_request(data):
        normalized["classification"] = "unknown"

    return normalized


def _normalize_direct_response_markdown(response: str) -> str:
    response = response.strip()
    if not response:
        return response

    response = response.replace("## Technical Details", "## Technical Details (optional)")

    if "## Summary" in response:
        return response

    summary = response
    technical = ""

    technical_marker = re.search(r"(?im)^technical details:\s*", response)
    if technical_marker:
        summary = response[:technical_marker.start()].strip()
        technical = response[technical_marker.end():].strip()

    summary = re.sub(r"(?im)^short summary:\s*", "", summary, count=1).strip()
    summary = re.sub(r"(?im)^summary:\s*", "", summary, count=1).strip()

    if not summary:
        summary = response

    normalized = f"## Summary\n{summary}"
    if technical:
        normalized += f"\n\n## Technical Details (optional)\n{technical}"
    return normalized


def _build_resume_state(result_payload: dict) -> dict:
    return {
        "phase1Runtime": bool(result_payload.get("runId")),
        "runId": result_payload.get("runId"),
        "runtimeProfileId": result_payload.get("runtimeProfileId"),
        "runtimeSpecId": result_payload.get("runtimeSpecId"),
        "artifactKeys": result_payload.get("artifactKeys"),
        "eventStats": result_payload.get("eventStats"),
        "targetRepos": result_payload.get("targetRepos") or [],
        "branchName": result_payload.get("branchName") or "",
    }


def _build_agent_run_update_kwargs(
    result_payload: dict,
    *,
    completed_at: datetime,
) -> dict:
    values = {
        "status": result_payload["status"],
        "runtime_spec_id": result_payload.get("runtimeSpecId"),
        "error_message": result_payload.get("failureReason"),
        "branch_name": result_payload.get("branchName"),
    }
    if result_payload["status"] != "needs_input":
        values["completed_at"] = completed_at
        values["duration_seconds"] = result_payload.get("durationSeconds")
    return values


def _resolve_phase1_resume_run_id(data: dict, agent_session) -> str | None:
    payload_run_id = data.get("runId")
    if isinstance(payload_run_id, str) and payload_run_id:
        return payload_run_id

    result = getattr(agent_session, "result", None)
    if not isinstance(result, dict):
        return None

    stored_run_id = result.get("runId")
    if isinstance(stored_run_id, str) and stored_run_id:
        return stored_run_id
    return None


def _first_value(d: dict) -> str | None:
    """Return the first value from a dict, or None if empty."""
    for v in d.values():
        return v
    return None


async def _publish_result(payload: dict) -> None:
    """Publish result to the agent.result queue."""
    result_queue = Queue(
        "agent.result",
        {"connection": {"host": settings.redis_host, "port": settings.redis_port}},
    )
    await result_queue.add("result", payload)
    await result_queue.close()


async def _store_agent_memory(
    data: dict,
    outcome: dict,
    result_payload: dict,
    session_id: str,
    log,
) -> None:
    """Store a memory record after a successful agent run."""
    from src.services.agent_memory import store_memory

    outcome_type = outcome.get("outcome", "failed")
    target_repos = data.get("targetRepos", [])

    # Build summary from outcome
    summary = outcome.get("response", "") or ""
    if outcome_type == "pr_created":
        files_summary = result_payload.get("filesChangedSummary", "")
        summary = f"Created PR for ticket. {files_summary}"[:500]

    if not summary:
        summary = f"Resolved ticket ({outcome_type})"

    # Extract keywords from title + description
    title = data.get("ticketTitle", "")
    description = data.get("ticketDescription", "")

    import re
    text = f"{title} {description}".lower()
    words = re.findall(r"[a-z0-9]+", text)
    stopwords = {
        "the", "and", "for", "that", "this", "with", "from", "are", "was",
        "not", "but", "have", "has", "had", "been", "will", "can", "should",
    }
    keywords = list(dict.fromkeys(w for w in words if len(w) >= 3 and w not in stopwords))[:15]

    if not keywords:
        return

    # Store for each target repo
    for repo in target_repos:
        files_changed = []
        if outcome_type == "pr_created":
            fs = result_payload.get("filesChangedSummary", "")
            if isinstance(fs, list):
                files_changed = fs
            elif isinstance(fs, str) and fs:
                files_changed = [fs]

        pr_url = result_payload.get("prUrl")

        async with async_session_factory() as db_session:
            await store_memory(
                db_session,
                tenant_id=data.get("tenantId", ""),
                repo_full_name=repo,
                ticket_id=data.get("ticketId", ""),
                session_id=session_id,
                classification=data.get("classification", "unknown"),
                summary=summary,
                keywords=keywords,
                resolution_type=outcome_type,
                files_changed=files_changed,
                pr_url=pr_url,
            )
            await db_session.commit()

    log.info("Stored agent memory", repos=target_repos, outcome=outcome_type)


_CLI_INSTALL_COMMANDS = {
    "codex": "npm install -g @openai/codex@latest",
    "claude": "npm install -g @anthropic-ai/claude-code@latest",
    "claude_code": "npm install -g @anthropic-ai/claude-code@latest",
    "opencode": "npm install -g opencode-ai@latest",
}

_CLI_CHECK_COMMANDS = {
    "codex": "which codex",
    "claude": "which claude",
    "claude_code": "which claude",
    "opencode": "which opencode",
}


async def _ensure_node_version_manager(environment, log, backend_id: str = "") -> None:
    """Detect fnm/nvm on the remote machine and add to .env.agent for a modern Node."""
    env_agent = f"{environment.working_dir}/.env.agent"

    # Claude Code requires Node >= 18; other backends need >= 16
    min_node = 18 if backend_id in ("claude", "claude_code") else 16

    # Skip if already configured
    check = await environment.run_command(
        f'grep -q "fnm\\|nvm" {env_agent} 2>/dev/null && echo yes || echo no',
        timeout=10,
    )
    if check.stdout.strip() == "yes":
        # Even if configured, verify the Node version meets our minimum
        ver = await environment.run_command(
            f'source {env_agent} 2>/dev/null; node -e "process.exit(parseInt(process.version.slice(1)) < {min_node} ? 1 : 0)" 2>/dev/null',
            timeout=10,
        )
        if ver.exit_code == 0:
            return
        log.warning("fnm/nvm configured but Node version too old, reconfiguring", min_node=min_node)

    # Check system Node version
    ver = await environment.run_command(
        f"node -e \"process.exit(parseInt(process.version.slice(1)) < {min_node} ? 1 : 0)\" 2>/dev/null",
        timeout=10,
    )
    if ver.exit_code == 0:
        return  # Node already meets minimum

    # Try fnm
    fnm_check = await environment.run_command(
        'test -d "$HOME/.local/share/fnm" && echo found || echo missing',
        timeout=10,
    )
    if fnm_check.stdout.strip() == "found":
        log.info("Detected fnm, adding to .env.agent", min_node=min_node)
        # Use fnm use <min_node> to select the right version
        await environment.run_command(
            f"""cat >> {env_agent} << 'ENVEOF'
# fnm node version manager
export FNM_PATH="$HOME/.local/share/fnm"
export PATH="$FNM_PATH:$PATH"
eval "$(fnm env)"
fnm use {min_node} --silent-if-unchanged 2>/dev/null || true
ENVEOF""",
            timeout=10,
        )
        # Verify the selected Node actually works (GLIBC compatibility)
        glibc_check = await environment.run_command(
            f'source {env_agent} 2>/dev/null; node -e "console.log(process.version)" 2>&1',
            timeout=10,
        )
        if "GLIBC" in glibc_check.stdout or "GLIBC" in glibc_check.stderr:
            log.error(
                "Node requires newer GLIBC than available on this system",
                min_node=min_node,
                output=(glibc_check.stderr or glibc_check.stdout)[:300],
            )
            raise RuntimeError(
                f"Node {min_node}+ requires a newer GLIBC version than available on this system. "
                f"Upgrade the OS or use a different environment backend."
            )
        return

    # Try nvm
    nvm_check = await environment.run_command(
        'test -d "$HOME/.nvm" && echo found || echo missing',
        timeout=10,
    )
    if nvm_check.stdout.strip() == "found":
        log.info("Detected nvm, adding to .env.agent", min_node=min_node)
        await environment.run_command(
            f"""cat >> {env_agent} << 'ENVEOF'
# nvm node version manager
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && source "$NVM_DIR/nvm.sh"
nvm use {min_node} 2>/dev/null || true
ENVEOF""",
            timeout=10,
        )
        return

    log.warning("No node version manager found and system Node is too old", min_node=min_node)


async def _ensure_agent_cli(environment, backend_id: str, log) -> None:
    """Check if the agent CLI is available in the environment, install if missing."""
    if backend_id == "mock":
        return

    check_cmd = _CLI_CHECK_COMMANDS.get(backend_id)
    if not check_cmd:
        return

    # Ensure modern Node is available before checking/installing CLIs
    await _ensure_node_version_manager(environment, log, backend_id=backend_id)

    result = await environment.run_command(check_cmd, timeout=10)
    if result.exit_code == 0:
        log.debug("Agent CLI available", backend=backend_id, path=result.stdout.strip())
        return

    # CLI not found — try to install it
    install_cmd = _CLI_INSTALL_COMMANDS.get(backend_id)
    if not install_cmd:
        log.warning("No install command for agent CLI", backend=backend_id)
        return

    # First check if npm/node is available
    node_check = await environment.run_command("which npm", timeout=10)
    if node_check.exit_code != 0:
        log.warning(
            "npm not available in environment, cannot install agent CLI",
            backend=backend_id,
        )
        return

    # Prefer user-local installs first. They avoid noisy permission failures in
    # sandboxed backends like E2B while still working for local and SSH homes.
    # Fall back to global and sudo only if that path fails.
    strategies = [
        ("user-local", install_cmd.replace("npm install -g", "npm install -g --prefix $HOME/.local")),
        ("global", install_cmd),
        ("sudo", f"sudo {install_cmd}"),
    ]

    install_result = None
    for strategy_name, strategy_cmd in strategies:
        log.info("Installing agent CLI", backend=backend_id, strategy=strategy_name)
        try:
            install_result = await environment.run_command(strategy_cmd, timeout=300)
            if install_result.exit_code == 0:
                log.info("Agent CLI installed", backend=backend_id, strategy=strategy_name)
                break
            else:
                log.warning(
                    "Install strategy failed",
                    strategy=strategy_name,
                    exit_code=install_result.exit_code,
                    stderr=install_result.stderr[:300],
                )
        except Exception as e:
            log.warning("Install strategy raised exception", strategy=strategy_name, error=str(e)[:200])
            install_result = None

    if install_result is None or install_result.exit_code != 0:
        stderr = install_result.stderr[:500] if install_result else "unknown error"
        log.error(
            "Failed to install agent CLI after all strategies",
            backend=backend_id,
            stderr=stderr,
        )
        raise RuntimeError(f"Agent CLI '{backend_id}' not available and installation failed")

    # Ensure user-local bin and npm global bin are in PATH for subsequent commands
    env_agent = f"{environment.working_dir}/.env.agent"
    await environment.run_command(
        f'grep -q "/.local/bin" {env_agent} 2>/dev/null || '
        f'echo \'export PATH="$HOME/.local/bin:$(npm config get prefix 2>/dev/null)/bin:$PATH"\' >> {env_agent}',
        timeout=10,
    )

    # Verify the CLI is now findable
    verify = await environment.run_command(check_cmd, timeout=10)
    if verify.exit_code != 0:
        log.warning(
            "Agent CLI installed but not in PATH, checking common locations",
            backend=backend_id,
        )
        # Try to find it
        find_result = await environment.run_command(
            f"find $HOME/.local/bin /usr/local/bin /usr/lib/node_modules/.bin -name '{backend_id}' 2>/dev/null | head -1",
            timeout=10,
        )
        if find_result.stdout.strip():
            bin_dir = "/".join(find_result.stdout.strip().split("/")[:-1])
            await environment.run_command(
                f'echo \'export PATH="{bin_dir}:$PATH"\' >> {env_agent}',
                timeout=10,
            )
            log.info("Added CLI location to PATH", backend=backend_id, bin_dir=bin_dir)
        else:
            log.error("Cannot find installed CLI binary", backend=backend_id)
            raise RuntimeError(f"Agent CLI '{backend_id}' installed but not findable in PATH")

    log.info("Agent CLI ready", backend=backend_id)


async def _heartbeat_loop(session_id: str, environment) -> None:
    """Periodically record heartbeats for a running session."""
    while True:
        try:
            await asyncio.sleep(30)
            alive = await environment.heartbeat()
            if alive:
                async with async_session_factory() as db_session:
                    await session_mgr.record_heartbeat(db_session, session_id)
                    await db_session.commit()
            else:
                logger.warning("Environment heartbeat failed", session_id=session_id)
                break
        except asyncio.CancelledError:
            break
        except Exception as e:
            logger.warning("Heartbeat error", session_id=session_id, error=str(e))

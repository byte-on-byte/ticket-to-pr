"""Agent worker that handles agent.execute and agent.resume queue jobs.

This worker runs with long timeouts and low concurrency, as each job
runs a coding agent inside a DevEnvironment (potentially 30-60+ minutes).
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone

from bullmq import Queue

from src.coding_agents.environment_agent import EnvironmentCodingAgent
from src.config import settings
from src.db.session import async_session_factory
from src.environments.factory import get_environment
from src.environments.types import EnvironmentBackend, EnvironmentConfig
from src.sessions.manager import SessionManager
from src.stages.result_collection import collect_pr_details, detect_outcome
from src.shared.logger import logger


session_mgr = SessionManager()


async def process_agent_execute(job, token):
    """Process an agent.execute job — run the coding agent in the environment."""
    data = job.data
    session_id = data["sessionId"]
    log = logger.bind(job_id=job.id, session_id=session_id)
    log.info("Agent execute job started")

    environment = None

    try:
        # Reconnect to the provisioned environment
        # Merge metadata (contains sandbox_id, host info, etc.) into config
        config_with_meta = {**data.get("environmentConfig", {}), **data.get("environmentMetadata", {})}
        env_config = EnvironmentConfig(
            backend=EnvironmentBackend(data["environmentBackend"]),
            config=config_with_meta,
            tenant_id=data["tenantId"],
        )
        environment = get_environment(env_config)
        await environment.reconnect(data["environmentId"])

        # Update session status
        async with async_session_factory() as db_session:
            await session_mgr.update_status(db_session, session_id, "running")
            await db_session.commit()

        # Start heartbeat loop
        heartbeat_task = asyncio.create_task(
            _heartbeat_loop(session_id, environment)
        )

        # Run the coding agent
        agent = EnvironmentCodingAgent(
            backend_id=data["agentBackend"],
            environment=environment,
            credentials=data.get("agentCredentials", {}),
        )

        try:
            result = await agent.run(data["prompt"], environment.working_dir)
            if result:
                log.debug("Agent raw output (first 2000 chars)", output=result.output[:2000])
        except Exception as e:
            log.error("Agent execution failed", error=str(e))
            result = None

        # Stop heartbeat
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except asyncio.CancelledError:
            pass

        # Detect outcome from _result.json
        outcome = await detect_outcome(environment)
        outcome_type = outcome.get("outcome", "failed")

        log.info("Agent outcome detected", outcome=outcome_type)

        # Build result payload for agent.result queue
        result_payload = _build_result_payload(data, outcome)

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

        # Publish to agent.result queue
        await _publish_result(result_payload)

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
        failure_payload = {
            "ticketId": data.get("ticketId", ""),
            "tenantId": data.get("tenantId", ""),
            "status": "failed",
            "classification": data.get("classification", "unknown"),
            "failureReason": str(e),
            "replyMetadata": data.get("replyMetadata"),
            "sessionId": session_id,
            "completedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        }
        await _publish_result(failure_payload)
        raise

    finally:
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

    environment = None

    try:
        # Load session to get environment details
        async with async_session_factory() as db_session:
            agent_session = await session_mgr.get(db_session, session_id)
            if not agent_session:
                raise RuntimeError(f"Session not found: {session_id}")
            if agent_session.status != "awaiting_input":
                raise RuntimeError(f"Session not in awaiting_input state: {agent_session.status}")

            # Check resume count limit
            if agent_session.resume_count >= settings.max_resume_count:
                raise RuntimeError(f"Max resume count ({settings.max_resume_count}) exceeded")

            await session_mgr.increment_resume(db_session, session_id)
            await db_session.commit()

        # Reconnect to the same environment
        # Merge metadata (contains sandbox_id, host info, etc.) into config
        config_with_meta = {**data.get("environmentConfig", {}), **data.get("environmentMetadata", {})}
        env_config = EnvironmentConfig(
            backend=EnvironmentBackend(data["environmentBackend"]),
            config=config_with_meta,
            tenant_id=data["tenantId"],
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
        await environment.write_file("_prompt.md", resume_prompt)

        # Start heartbeat
        heartbeat_task = asyncio.create_task(
            _heartbeat_loop(session_id, environment)
        )

        # Run agent with resume prompt
        agent = EnvironmentCodingAgent(
            backend_id=data["agentBackend"],
            environment=environment,
            credentials=data.get("agentCredentials", {}),
        )

        try:
            await agent.run(resume_prompt, environment.working_dir)
        except Exception as e:
            log.error("Agent resume execution failed", error=str(e))

        # Stop heartbeat
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except asyncio.CancelledError:
            pass

        # Detect outcome (same flow as execute)
        outcome = await detect_outcome(environment)
        outcome_type = outcome.get("outcome", "failed")

        log.info("Agent resume outcome detected", outcome=outcome_type)

        result_payload = _build_result_payload(data, outcome)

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
                await session_mgr.set_awaiting_input(db_session, session_id, question)
                await db_session.commit()
            environment = None  # Keep alive

        else:
            error_msg = outcome.get("error", "Resume did not produce a valid outcome")
            async with async_session_factory() as db_session:
                await session_mgr.set_error(db_session, session_id, error_msg)
                await db_session.commit()

        await _publish_result(result_payload)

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

        failure_payload = {
            "ticketId": data.get("ticketId", ""),
            "tenantId": data.get("tenantId", ""),
            "status": "failed",
            "failureReason": str(e),
            "replyMetadata": data.get("replyMetadata"),
            "sessionId": session_id,
            "completedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        }
        await _publish_result(failure_payload)
        raise

    finally:
        if environment:
            try:
                await environment.cleanup()
            except Exception as e:
                log.warning("Failed to cleanup environment", error=str(e))


def _build_result_payload(data: dict, outcome: dict) -> dict:
    """Build the result payload from job data and detected outcome."""
    outcome_type = outcome.get("outcome", "failed")

    status_map = {
        "pr_created": "pr_created",
        "resolved": "resolved",
        "answered": "resolved",
        "needs_input": "needs_input",
        "failed": "failed",
    }

    return {
        "ticketId": data.get("ticketId", ""),
        "tenantId": data.get("tenantId", ""),
        "status": status_map.get(outcome_type, "failed"),
        "classification": data.get("classification", "unknown"),
        "classificationConfidence": data.get("classificationConfidence", 0),
        "replyMetadata": data.get("replyMetadata"),
        "targetRepos": data.get("targetRepos"),
        "branchName": data.get("branchName"),
        "isFollowUp": data.get("isFollowUp", False),
        "previousPrUrl": data.get("previousPrUrl"),
        "previousPrNumber": data.get("previousPrNumber"),
        "durationSeconds": 0,  # Will be computed from session timestamps
        "completedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        "failureReason": outcome.get("error") if outcome_type == "failed" else None,
    }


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

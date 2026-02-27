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
from src.mcp.lifecycle import MCPLifecycleManager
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
    mcp_manager = None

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
                    async with async_session_factory() as db_session:
                        await session_mgr.update_status(
                            db_session, session_id, "running",
                            agent_phase="investigation",
                        )
                        await db_session.commit()

                    investigation_findings = await run_investigation(
                        environment,
                        backend_id=data["agentBackend"],
                        credentials=data.get("agentCredentials", {}),
                        title=data.get("ticketTitle", ""),
                        description=data.get("ticketDescription", ""),
                        mcp_config_path=mcp_config_path,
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

        # Start heartbeat loop
        heartbeat_task = asyncio.create_task(
            _heartbeat_loop(session_id, environment)
        )

        # Run the coding agent
        agent = EnvironmentCodingAgent(
            backend_id=data["agentBackend"],
            environment=environment,
            credentials=data.get("agentCredentials", {}),
            repo_profiles=data.get("repoProfiles", {}),
            mcp_config_path=mcp_config_path,
            tenant_environment_profiles=data.get("tenantEnvironmentProfiles", {}),
        )

        parsed_meta = {}
        try:
            result = await agent.run(data["prompt"], environment.working_dir)
            if result:
                log.debug("Agent raw output (first 2000 chars)", output=result.output[:2000])
                # Parse structured output from Claude Code (--output-format json)
                parsed_meta = _parse_agent_output(result.output, data["agentBackend"], log)
        except Exception as e:
            log.error("Agent execution failed", error=str(e))
            result = None

        # Stop heartbeat
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except asyncio.CancelledError:
            pass

        # Store observability metadata
        mcp_servers = ["playwright"] if mcp_config_path else None
        await _store_session_metadata(session_id, parsed_meta, mcp_servers)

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

        # Phase 4: Store agent memory after successful outcomes
        if settings.enable_agent_memory and outcome_type in ("pr_created", "resolved"):
            try:
                await _store_agent_memory(data, outcome, result_payload, session_id, log)
            except Exception as e:
                log.warning("Failed to store agent memory", error=str(e))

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

    environment = None
    mcp_manager = None
    claude_session_id = None

    try:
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

                # Mark session as completed
                await session_mgr.update_status(db_session, session_id, "completed")
                await db_session.commit()

                # Re-enqueue ticket with user's answer as a hint for the LLM
                ticket_queue = Queue(
                    "ticket.created",
                    {"connection": {"host": settings.redis_host, "port": settings.redis_port}},
                )
                await ticket_queue.add("ticket", {
                    "ticket": original_ticket,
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

            # Grab claude_session_id for native resume
            claude_session_id = agent_session.claude_session_id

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

        # Set up MCP (browser tools) if Node.js is available
        mcp_manager = MCPLifecycleManager(environment)
        mcp_config_path = await mcp_manager.setup()

        # Start heartbeat
        heartbeat_task = asyncio.create_task(
            _heartbeat_loop(session_id, environment)
        )

        # Run agent with resume — use native session resume if available
        agent = EnvironmentCodingAgent(
            backend_id=data["agentBackend"],
            environment=environment,
            credentials=data.get("agentCredentials", {}),
            repo_profiles=data.get("repoProfiles", {}),
            mcp_config_path=mcp_config_path,
            resume_session_id=claude_session_id,
        )

        parsed_meta = {}
        try:
            result = await agent.run(resume_prompt, environment.working_dir)
            if result:
                log.debug("Agent resume output (first 2000 chars)", output=result.output[:2000])
                parsed_meta = _parse_agent_output(result.output, data["agentBackend"], log)
        except Exception as e:
            log.error("Agent resume execution failed", error=str(e))

        # Stop heartbeat
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except asyncio.CancelledError:
            pass

        # Store observability metadata
        mcp_servers = ["playwright"] if mcp_config_path else None
        await _store_session_metadata(session_id, parsed_meta, mcp_servers)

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


def _parse_agent_output(raw_output: str, backend_id: str, log) -> dict:
    """Parse structured output from coding agent backends.

    Claude Code with --output-format json returns a JSON object with:
    - result: the agent's text output
    - session_id: for session resumption
    - token_usage: {input, output}
    - num_turns: how many turns the agent took

    Returns parsed metadata dict (empty if not parseable).
    """
    if backend_id not in ("claude", "claude_code"):
        return {}

    try:
        output_data = json.loads(raw_output)
        session_id = output_data.get("session_id", "")
        num_turns = output_data.get("num_turns", 0)
        cost = output_data.get("cost_usd", 0)
        log.info(
            "Parsed Claude Code JSON output",
            claude_session_id=session_id,
            num_turns=num_turns,
            cost_usd=cost,
        )
        return output_data
    except (json.JSONDecodeError, TypeError):
        # Not JSON — agent may have been interrupted or using older version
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


async def _ensure_agent_cli(environment, backend_id: str, log) -> None:
    """Check if the agent CLI is available in the environment, install if missing."""
    if backend_id == "mock":
        return

    check_cmd = _CLI_CHECK_COMMANDS.get(backend_id)
    if not check_cmd:
        return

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

    # Try installation strategies in order:
    # 1. Global install (works if user has write access to node_modules)
    # 2. User-local prefix (avoids permission issues in sandboxes)
    # 3. Sudo global install (if sudo is available)
    strategies = [
        ("global", install_cmd),
        ("user-local", install_cmd.replace("npm install -g", "npm install -g --prefix $HOME/.local")),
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

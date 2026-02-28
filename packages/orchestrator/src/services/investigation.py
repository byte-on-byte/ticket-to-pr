"""Pre-coding investigation agent for complex bugs."""
from __future__ import annotations

import json
import time

from src.config import settings
from src.environments.types import DevEnvironment
from src.shared.logger import logger


# Classifications and capabilities that warrant investigation
_INVESTIGATION_CLASSIFICATIONS = {"bug"}
_INVESTIGATION_KEYWORDS = {
    "crash", "error", "exception", "traceback", "stack trace",
    "intermittent", "flaky", "race condition", "deadlock", "timeout",
    "memory leak", "performance", "slow", "regression",
}


def should_investigate(
    classification: str,
    capabilities: list[str] | None = None,
    description: str = "",
) -> bool:
    """Decide if an investigation agent should run before coding.

    Returns True for bugs that are complex enough to warrant investigation.
    """
    if not settings.enable_investigation:
        return False

    # Only investigate bugs
    if classification not in _INVESTIGATION_CLASSIFICATIONS:
        return False

    # Check for complexity keywords in description
    desc_lower = description.lower()
    has_complexity_keyword = any(kw in desc_lower for kw in _INVESTIGATION_KEYWORDS)

    # Investigate if the description mentions complex scenarios
    # or if the description is long (suggesting a complex issue)
    if has_complexity_keyword or len(description) > 500:
        return True

    return False


_INVESTIGATION_PROMPT = """You are investigating a bug before any code changes are made.
Your goal is to understand the root cause, NOT to fix it.

## Instructions
1. Read relevant source files mentioned in the ticket or error
2. Search for related code patterns (grep for error messages, function names)
3. If database clients are available, check for data issues
4. If logs are available, check for error patterns
5. Check git history for recent changes to affected files

## Output
Write your findings to `_investigation.json` with this format:
```json
{{
    "root_cause": "Brief description of the root cause",
    "affected_files": ["path/to/file1.py", "path/to/file2.py"],
    "related_code": "Key code snippets or patterns relevant to the fix",
    "suggested_approach": "How to fix this (high-level strategy)",
    "confidence": "high|medium|low",
    "additional_context": "Any other useful findings"
}}
```

IMPORTANT: Write `_investigation.json` when done. Do NOT modify any code or create commits.
Do NOT write `_result.json` — that is for the coding agent.

## Ticket
- Title: {title}
- Description: {description}
"""


async def run_investigation(
    environment: DevEnvironment,
    *,
    backend_id: str,
    credentials: dict,
    title: str,
    description: str,
    timeout: int | None = None,
    mcp_config_path: str | None = None,
    on_chunk=None,
) -> dict | None:
    """Run an investigation agent and return its findings.

    Returns the parsed _investigation.json contents, or None if investigation
    failed or timed out.
    """
    from src.coding_agents.environment_agent import EnvironmentCodingAgent

    if timeout is None:
        timeout = min(
            int(settings.agent_timeout_seconds * settings.investigation_timeout_fraction),
            settings.investigation_max_timeout,
        )

    log = logger.bind(phase="investigation")
    log.info("Starting investigation", timeout=timeout)

    prompt = _INVESTIGATION_PROMPT.format(
        title=title,
        description=description,
    )

    # Write investigation prompt
    await environment.write_file("_investigation_prompt.md", prompt)

    start_time = time.monotonic()

    try:
        agent = EnvironmentCodingAgent(
            backend_id=backend_id,
            environment=environment,
            credentials=credentials,
            mcp_config_path=mcp_config_path,
        )

        # Use the investigation prompt directly
        await agent.run(prompt, environment.working_dir, on_chunk=on_chunk)

        # Read investigation results
        try:
            content = await environment.read_file("_investigation.json")
            findings = json.loads(content)
            log.info(
                "Investigation complete",
                confidence=findings.get("confidence", "unknown"),
                affected_files=len(findings.get("affected_files", [])),
            )
            return findings
        except (FileNotFoundError, json.JSONDecodeError) as e:
            log.warning("Investigation did not produce valid results", error=str(e))
            return None

    except Exception as e:
        log.warning("Investigation failed", error=str(e))
        return None

    finally:
        duration = time.monotonic() - start_time
        log.info("Investigation duration", duration_seconds=round(duration, 1))

        # Clean up investigation artifacts
        for artifact in ["_investigation_prompt.md"]:
            try:
                await environment.run_command(f"rm -f {artifact}")
            except Exception:
                pass


def render_investigation_section(findings: dict) -> str:
    """Render investigation findings as a markdown section for the coding prompt."""
    if not findings:
        return ""

    parts = ["## Investigation Findings"]
    parts.append("An investigation was run before coding. Here are the findings:\n")

    root_cause = findings.get("root_cause", "")
    if root_cause:
        parts.append(f"**Root cause:** {root_cause}\n")

    affected = findings.get("affected_files", [])
    if affected:
        files_str = ", ".join(f"`{f}`" for f in affected[:10])
        parts.append(f"**Affected files:** {files_str}\n")

    related = findings.get("related_code", "")
    if related:
        parts.append(f"**Related code:**\n```\n{related[:1000]}\n```\n")

    approach = findings.get("suggested_approach", "")
    if approach:
        parts.append(f"**Suggested approach:** {approach}\n")

    context = findings.get("additional_context", "")
    if context:
        parts.append(f"**Additional context:** {context}\n")

    confidence = findings.get("confidence", "")
    if confidence:
        parts.append(f"**Investigation confidence:** {confidence}")

    return "\n".join(parts)

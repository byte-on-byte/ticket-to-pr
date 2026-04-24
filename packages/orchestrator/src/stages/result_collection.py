from __future__ import annotations

import asyncio
import json
from collections.abc import Sequence

from src.environments.types import DevEnvironment
from src.shared.logger import logger


async def load_result_file(
    env: DevEnvironment,
    *,
    result_paths: Sequence[str] | None = None,
) -> tuple[dict | None, str | None, str | None]:
    """Load the first available result file from the environment.

    Returns `(parsed_result, raw_content, matched_path)`.
    """
    for result_path in result_paths or ("_result.json",):
        try:
            raw = await env.read_file(result_path)
        except FileNotFoundError:
            continue
        except Exception as exc:
            if _looks_like_missing_file_error(exc):
                continue
            raise

        parsed = _parse_result_json(raw, result_path=result_path)
        if parsed is None:
            return None, raw, result_path

        if not isinstance(parsed, dict):
            logger.warning("Result file did not contain a JSON object", result_path=result_path)
            return None, raw, result_path

        return parsed, raw, result_path

    return None, None, None


async def detect_outcome(
    env: DevEnvironment,
    *,
    result_paths: Sequence[str] | None = None,
    max_attempts: int = 5,
    retry_delay_seconds: float = 0.25,
) -> dict:
    """Read a result file from the environment to detect the agent's outcome.

    Fail closed if no readable result file is present.
    """
    attempts = max(1, max_attempts)
    last_raw: str | None = None
    last_matched_path: str | None = None

    for attempt in range(1, attempts + 1):
        result, raw, matched_path = await load_result_file(env, result_paths=result_paths)
        if result is not None:
            logger.info(
                "Outcome detected from result file",
                result_path=matched_path,
                outcome=result.get("outcome"),
                attempt=attempt,
            )
            return result

        last_raw = raw
        last_matched_path = matched_path

        if attempt >= attempts:
            break

        logger.debug(
            "Result file not readable yet, retrying",
            attempt=attempt,
            max_attempts=attempts,
            result_path=matched_path,
        )
        await asyncio.sleep(retry_delay_seconds)

    logger.warning(
        "Could not read result file, failing closed",
        result_paths=list(result_paths or ("_result.json",)),
        matched_path=last_matched_path,
        had_raw_content=last_raw is not None,
    )
    return {
        "outcome": "failed",
        "error": "Agent did not produce a readable _result.json result file",
    }


async def _detect_from_git_state(env: DevEnvironment) -> dict:
    """Fallback: detect outcome by checking if any repos have new commits."""
    # Check if any repos have new branches
    result = await env.run_command(
        "find . -maxdepth 2 -name .git -type d -exec dirname {} \\; 2>/dev/null"
    )
    if result.exit_code != 0 or not result.stdout.strip():
        return {"outcome": "failed", "error": "No repos found and no _result.json"}

    has_changes = False
    for repo_dir in result.stdout.strip().split("\n"):
        repo_dir = repo_dir.strip()
        if not repo_dir:
            continue

        # Check for unpushed commits (agent may have committed but not pushed)
        branch_result = await env.run_command(
            f"cd {repo_dir} && git log --oneline HEAD --not --remotes 2>/dev/null | head -1"
        )
        if branch_result.stdout.strip():
            has_changes = True
            # Push the branch so it can become a PR
            logger.info(
                "Git fallback: found unpushed commits, pushing branch",
                repo_dir=repo_dir,
                commit=branch_result.stdout.strip()[:80],
            )
            branch_name_result = await env.run_command(
                f"cd {repo_dir} && git rev-parse --abbrev-ref HEAD"
            )
            branch = branch_name_result.stdout.strip()
            push_result = await env.run_command(
                f"cd {repo_dir} && git push origin {branch} 2>&1",
                timeout=60,
            )
            if push_result.exit_code != 0:
                logger.warning(
                    "Git fallback: push failed",
                    stderr=push_result.stderr[:300],
                )

    if has_changes:
        return {
            "outcome": "pr_created",
            "response": "Changes committed and pushed (detected via git fallback).",
            "classification": "bug",
        }

    # Second check: agent may have already pushed. Look for non-main branches
    # with commits ahead of origin/main.
    for repo_dir in result.stdout.strip().split("\n"):
        repo_dir = repo_dir.strip()
        if not repo_dir:
            continue

        branch_result = await env.run_command(
            f"cd {repo_dir} && git rev-parse --abbrev-ref HEAD"
        )
        branch = branch_result.stdout.strip()
        if branch in ("main", "master", "HEAD", ""):
            continue

        # Branch is not main — check if it has commits ahead of origin/main
        ahead_result = await env.run_command(
            f"cd {repo_dir} && git log --oneline {branch} --not origin/main 2>/dev/null | head -1"
        )
        if ahead_result.stdout.strip():
            logger.info(
                "Git fallback: found pushed branch with commits ahead of main",
                repo_dir=repo_dir,
                branch=branch,
                commit=ahead_result.stdout.strip()[:80],
            )
            return {
                "outcome": "pr_created",
                "response": f"Changes on branch {branch} (detected via git fallback).",
                "classification": "bug",
            }

    # No changes detected
    return {
        "outcome": "failed",
        "error": "Agent did not produce any output or write _result.json",
    }


def _looks_like_missing_file_error(error: Exception) -> bool:
    message = str(error).lower()
    return (
        "not found" in message
        or "no such file" in message
        or "does not exist" in message
    )


def _parse_result_json(raw: str, *, result_path: str) -> dict | None:
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        repaired = _repair_control_chars_in_json_strings(raw)
        if repaired != raw:
            try:
                parsed = json.loads(repaired)
                logger.warning(
                    "Repaired malformed result file with escaped control characters",
                    result_path=result_path,
                    error=str(exc),
                )
                return parsed
            except json.JSONDecodeError:
                pass

        logger.warning(
            "Could not parse result file",
            result_path=result_path,
            error=str(exc),
        )
        return None


def _repair_control_chars_in_json_strings(raw: str) -> str:
    repaired: list[str] = []
    in_string = False
    escaping = False

    for ch in raw:
        if in_string:
            if escaping:
                repaired.append(ch)
                escaping = False
                continue

            if ch == "\\":
                repaired.append(ch)
                escaping = True
                continue

            if ch == '"':
                repaired.append(ch)
                in_string = False
                continue

            if ch == "\n":
                repaired.append("\\n")
                continue

            if ch == "\r":
                repaired.append("\\r")
                continue

            if ch == "\t":
                repaired.append("\\t")
                continue

            if ord(ch) < 0x20:
                repaired.append(f"\\u{ord(ch):04x}")
                continue

            repaired.append(ch)
            continue

        repaired.append(ch)
        if ch == '"':
            in_string = True

    return "".join(repaired)


async def collect_pr_details(
    env: DevEnvironment,
    target_repos: list[str],
    branch_name: str,
) -> dict:
    """After agent creates PRs, collect PR URLs, commits, and changed files."""
    result: dict = {
        "prUrls": {},
        "prNumbers": {},
        "commits": {},
        "branchName": branch_name,
        "filesChangedSummary": {},
    }

    for repo_name in target_repos:
        subdir = repo_name.replace("/", "--")

        # Get PR URL and number
        pr_result = await env.run_command(
            f"cd {subdir} && gh pr view {branch_name} --json url,number 2>&1"
        )
        if pr_result.exit_code == 0 and pr_result.stdout.strip():
            try:
                pr_data = json.loads(pr_result.stdout)
                if pr_data.get("url"):
                    result["prUrls"][repo_name] = pr_data["url"]
                if pr_data.get("number"):
                    result["prNumbers"][repo_name] = pr_data["number"]
            except json.JSONDecodeError:
                logger.debug("Failed to parse gh pr view output", output=pr_result.stdout[:200])
        else:
            logger.debug(
                "gh pr view failed",
                exit_code=pr_result.exit_code,
                stderr=pr_result.stderr[:200] if pr_result.stderr else "",
                stdout=pr_result.stdout[:200] if pr_result.stdout else "",
            )

        # Get commits
        commits_result = await env.run_command(
            f'cd {subdir} && git log --format="%H|%s|%an" {branch_name} --not main 2>/dev/null || '
            f'git log --format="%H|%s|%an" {branch_name} --not origin/main 2>/dev/null'
        )
        if commits_result.exit_code == 0 and commits_result.stdout.strip():
            commits = []
            for line in commits_result.stdout.strip().split("\n"):
                parts = line.split("|", 2)
                if len(parts) == 3:
                    commits.append({
                        "sha": parts[0],
                        "message": parts[1],
                        "author": parts[2],
                    })
            if commits:
                result["commits"][repo_name] = commits

        # Get changed files summary
        files_result = await env.run_command(
            f"cd {subdir} && git diff --name-status main...{branch_name} 2>/dev/null || "
            f"git diff --name-status origin/main...{branch_name} 2>/dev/null"
        )
        if files_result.exit_code == 0 and files_result.stdout.strip():
            files = []
            for line in files_result.stdout.strip().split("\n"):
                parts = line.split("\t", 1)
                if len(parts) == 2:
                    status_map = {"A": "added", "M": "modified", "D": "deleted"}
                    files.append({
                        "status": status_map.get(parts[0], "modified"),
                        "path": parts[1],
                    })
            if files:
                result["filesChangedSummary"][repo_name] = files

    return result

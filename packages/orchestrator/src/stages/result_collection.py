from __future__ import annotations

import json

from src.environments.types import DevEnvironment
from src.shared.logger import logger


async def detect_outcome(env: DevEnvironment) -> dict:
    """Read _result.json from the environment to detect the agent's outcome.

    Falls back to git state detection if _result.json is missing.
    """
    try:
        raw = await env.read_file("_result.json")
        result = json.loads(raw)
        logger.info("Outcome detected from _result.json", outcome=result.get("outcome"))
        return result
    except (FileNotFoundError, json.JSONDecodeError) as e:
        logger.warning("Could not read _result.json, falling back to git detection", error=str(e))
        return await _detect_from_git_state(env)


async def _detect_from_git_state(env: DevEnvironment) -> dict:
    """Fallback: detect outcome by checking if any branches were pushed."""
    # Check if any repos have new branches
    result = await env.run_command(
        "find . -maxdepth 2 -name .git -type d -exec dirname {} \\; 2>/dev/null"
    )
    if result.exit_code != 0 or not result.stdout.strip():
        return {"outcome": "failed", "error": "No repos found and no _result.json"}

    pr_urls: dict[str, str] = {}
    for repo_dir in result.stdout.strip().split("\n"):
        repo_dir = repo_dir.strip()
        if not repo_dir:
            continue

        # Check for unpushed branches (agent may have committed but not pushed)
        branch_result = await env.run_command(
            f"cd {repo_dir} && git log --oneline HEAD --not --remotes 2>/dev/null | head -1"
        )
        if branch_result.stdout.strip():
            # There are unpushed commits — agent made changes but didn't follow protocol
            return {
                "outcome": "failed",
                "error": "Agent made commits but did not write _result.json or push/create PR",
            }

    # No changes detected
    return {
        "outcome": "failed",
        "error": "Agent did not produce any output or write _result.json",
    }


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

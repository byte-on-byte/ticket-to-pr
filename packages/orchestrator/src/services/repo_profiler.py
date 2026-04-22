from __future__ import annotations

import base64
import json
import os
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import openai

from src.config import settings
from src.shared.logger import logger

MAX_FILE_BYTES = 3000
MAX_TREE_LINES = 80
MAX_TREE_DEPTH = 2


def _redact_sensitive_text(text: str, secrets: list[str]) -> str:
    redacted = text
    for secret in secrets:
        if secret:
            redacted = redacted.replace(secret, "[REDACTED]")
    return redacted


def _read_file_truncated(path: Path, max_bytes: int = MAX_FILE_BYTES) -> str | None:
    """Read a file, truncating to max_bytes. Returns None if file doesn't exist."""
    if not path.exists():
        return None
    try:
        content = path.read_text(encoding="utf-8", errors="replace")
        return content[:max_bytes]
    except Exception:
        return None


def _get_directory_tree(repo_dir: Path, max_depth: int = MAX_TREE_DEPTH, max_lines: int = MAX_TREE_LINES) -> str:
    """Generate a simple directory tree, excluding .git."""
    lines: list[str] = []

    def _walk(current: Path, prefix: str, depth: int) -> None:
        if depth > max_depth or len(lines) >= max_lines:
            return
        try:
            entries = sorted(current.iterdir(), key=lambda e: (not e.is_dir(), e.name))
        except PermissionError:
            return
        for entry in entries:
            if entry.name.startswith(".git"):
                continue
            if len(lines) >= max_lines:
                lines.append(f"{prefix}... (truncated)")
                return
            if entry.is_dir():
                lines.append(f"{prefix}{entry.name}/")
                _walk(entry, prefix + "  ", depth + 1)
            else:
                lines.append(f"{prefix}{entry.name}")

    _walk(repo_dir, "", 0)
    return "\n".join(lines)


def _detect_project_files(repo_dir: Path) -> dict[str, str | None]:
    """Read common project config files."""
    files_to_check = [
        "CLAUDE.md",
        "README.md",
        "package.json",
        "pyproject.toml",
        "Cargo.toml",
        "go.mod",
    ]
    result = {}
    for fname in files_to_check:
        content = _read_file_truncated(repo_dir / fname)
        if content is not None:
            result[fname] = content
    return result


PROFILE_PROMPT = """Analyze this repository and produce a structured JSON profile.

Repository: {repo_name}

## Files found:
{file_contents}

## Directory tree:
{tree}

Respond with ONLY a JSON object matching this schema:
{{
  "purpose": "<1-2 sentence description of what this repo does>",
  "tech_stack": ["<language>", "<framework>", ...],
  "key_directories": {{"<dir>": "<description>", ...}},
  "common_issue_types": ["<issue type>", ...],
  "lint_command": "<command or null>",
  "test_command": "<command or null>",
  "build_command": "<command or null>",
  "entry_points": ["<file>", ...],
  "has_claude_md": <true|false>,
  "claude_md_summary": "<summary or null>",
  "repo_size_estimate": "<small|medium|large>"
}}

Infer lint/test/build commands from package.json scripts, pyproject.toml, Makefile, etc.
If you cannot determine a field, use null or empty array."""


OpenAIClient = getattr(openai, "OpenAI", None)


def _create_profile_response(*, api_key: str, prompt: str):
    if OpenAIClient is not None:
        client = OpenAIClient(api_key=api_key)
        return client.chat.completions.create(
            model=settings.openai_model,
            max_tokens=1024,
            messages=[{"role": "user", "content": prompt}],
        )

    openai.api_key = api_key
    return openai.ChatCompletion.create(
        model=settings.openai_model,
        max_tokens=1024,
        messages=[{"role": "user", "content": prompt}],
    )


async def generate_profile_for_repo(
    repo_name: str,
    clone_url: str,
    branch: str,
    auth_token: str | None = None,
    openai_api_key: str = "",
) -> dict[str, Any]:
    """Clone a repo (shallow), read key files, use LLM to generate a structured profile."""
    log = logger.bind(repo=repo_name)

    with tempfile.TemporaryDirectory() as tmpdir:
        repo_dir = Path(tmpdir) / "repo"

        clone_args = [
            "git",
            "clone",
            "--depth",
            "1",
            "--branch",
            branch,
            "--single-branch",
        ]
        redact_candidates = [auth_token or ""]
        clone_env = None
        if auth_token and clone_url.startswith("https://"):
            basic_auth = base64.b64encode(
                f"x-access-token:{auth_token}".encode("utf-8")
            ).decode("ascii")
            redact_candidates.append(basic_auth)
            clone_env = {
                **os.environ,
                "GIT_CONFIG_COUNT": "1",
                "GIT_CONFIG_KEY_0": "http.extraHeader",
                "GIT_CONFIG_VALUE_0": f"AUTHORIZATION: basic {basic_auth}",
            }

        # Shallow clone
        try:
            subprocess.run(
                [*clone_args, clone_url, str(repo_dir)],
                capture_output=True,
                text=True,
                timeout=120,
                check=True,
                env=clone_env,
            )
        except subprocess.CalledProcessError as e:
            safe_stderr = _redact_sensitive_text(e.stderr[:500], redact_candidates)
            log.error("Git clone failed", stderr=safe_stderr)
            raise RuntimeError(
                f"Failed to clone {repo_name}: {_redact_sensitive_text(e.stderr[:200], redact_candidates)}"
            )

        # Read project files
        project_files = _detect_project_files(repo_dir)
        tree = _get_directory_tree(repo_dir)

        file_contents_parts = []
        for fname, content in project_files.items():
            file_contents_parts.append(f"### {fname}\n```\n{content}\n```")

        file_contents = "\n\n".join(file_contents_parts) if file_contents_parts else "(no recognizable project files found)"

    # Generate profile via LLM
    prompt = PROFILE_PROMPT.format(
        repo_name=repo_name,
        file_contents=file_contents,
        tree=tree,
    )

    effective_key = openai_api_key or settings.openai_api_key
    response = _create_profile_response(
        api_key=effective_key,
        prompt=prompt,
    )

    response_text = response.choices[0].message.content.strip()

    try:
        profile = json.loads(response_text)
    except json.JSONDecodeError:
        # Try to extract JSON from markdown code block
        start = response_text.find("{")
        end = response_text.rfind("}") + 1
        if start >= 0 and end > start:
            profile = json.loads(response_text[start:end])
        else:
            log.warning("Failed to parse LLM profile response", response=response_text[:200])
            profile = {"purpose": "", "tech_stack": [], "repo_size_estimate": "unknown"}

    log.info("Profile generated", purpose=profile.get("purpose", "")[:80])
    return profile

from __future__ import annotations

import inspect
import json
import shlex
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable, Union

from .codex_events import NormalizedEvent, parse_codex_jsonl_line
from .materializer import MaterializedRuntime


EventHandler = Callable[[NormalizedEvent], Union[object, Awaitable[object]]]


@dataclass(frozen=True)
class EnvironmentRuntimePaths:
    workspace_root: str
    run_root: str
    codex_home: str
    mounted_skills_dir: str
    prompt_path: str
    result_path: str


@dataclass(frozen=True)
class CodexExecutionResult:
    command: str
    remote_workspace_root: str
    remote_codex_home: str
    exit_code: int | None
    jsonl_path: Path
    stderr_path: Path

    @property
    def succeeded(self) -> bool:
        return self.exit_code == 0


async def run_codex(
    *,
    environment,
    materialized_runtime: MaterializedRuntime,
    prompt: str,
    api_key: str | None = None,
    resume_session_id: str | None = None,
    on_event: EventHandler,
) -> CodexExecutionResult:
    remote_paths = _build_environment_runtime_paths(
        environment=environment,
        materialized_runtime=materialized_runtime,
    )
    await _stage_materialized_runtime(environment=environment, materialized_runtime=materialized_runtime)
    await _bootstrap_codex_login(
        environment=environment,
        remote_paths=remote_paths,
        api_key=api_key,
    )

    materialized_runtime.prompt_path.write_text(prompt, encoding="utf-8")
    materialized_runtime.codex_jsonl_path.write_text("", encoding="utf-8")
    materialized_runtime.codex_stderr_path.write_text("", encoding="utf-8")

    await environment.write_file(
        materialized_runtime.workspace_relative_path(materialized_runtime.prompt_path),
        prompt,
    )
    await environment.write_file(
        materialized_runtime.workspace_relative_path(materialized_runtime.codex_jsonl_path),
        "",
    )
    await environment.write_file(
        materialized_runtime.workspace_relative_path(materialized_runtime.codex_stderr_path),
        "",
    )

    stdout_buffer = ""
    stderr_buffer = ""
    raw_stdout_parts: list[str] = []
    raw_stderr_parts: list[str] = []
    exit_code: int | None = None

    command = _build_codex_command(
        remote_paths=remote_paths,
        resume_session_id=resume_session_id,
    )
    await _emit_event(
        NormalizedEvent(
            name="codex.command.started",
            level="info",
            payload={
                "command": command,
                "remote_workspace_root": remote_paths.workspace_root,
                "remote_codex_home": remote_paths.codex_home,
                "resume_session_id": resume_session_id,
            },
        ),
        on_event,
    )

    async for chunk in environment.run_command_streaming(command):
        if chunk.stream == "stderr":
            raw_stderr_parts.append(chunk.text)
            stderr_buffer, _ = await _consume_stream_text(
                buffer=stderr_buffer,
                text=chunk.text,
                stream=chunk.stream,
                on_event=on_event,
            )
            continue

        raw_stdout_parts.append(chunk.text)
        stdout_buffer, event_exit_code = await _consume_stream_text(
            buffer=stdout_buffer,
            text=chunk.text,
            stream=chunk.stream,
            stderr_buffer=stderr_buffer,
            on_event=on_event,
        )
        if event_exit_code is not None:
            exit_code = event_exit_code
            stderr_buffer = ""

    flushed_stdout_exit_code = await _flush_buffer(stdout_buffer, "stdout", on_event)
    if flushed_stdout_exit_code is not None:
        exit_code = flushed_stdout_exit_code
    await _flush_buffer(stderr_buffer, "stderr", on_event)

    raw_stdout = "".join(raw_stdout_parts)
    raw_stderr = "".join(raw_stderr_parts)
    materialized_runtime.codex_jsonl_path.write_text(raw_stdout, encoding="utf-8")
    materialized_runtime.codex_stderr_path.write_text(raw_stderr, encoding="utf-8")

    await environment.write_file(
        materialized_runtime.workspace_relative_path(materialized_runtime.codex_jsonl_path),
        raw_stdout,
    )
    await environment.write_file(
        materialized_runtime.workspace_relative_path(materialized_runtime.codex_stderr_path),
        raw_stderr,
    )

    return CodexExecutionResult(
        command=command,
        remote_workspace_root=remote_paths.workspace_root,
        remote_codex_home=remote_paths.codex_home,
        exit_code=exit_code,
        jsonl_path=materialized_runtime.codex_jsonl_path,
        stderr_path=materialized_runtime.codex_stderr_path,
    )


def _build_environment_runtime_paths(*, environment, materialized_runtime: MaterializedRuntime) -> EnvironmentRuntimePaths:
    workspace_root = environment.working_dir.rstrip("/") or "/"
    return EnvironmentRuntimePaths(
        workspace_root=workspace_root,
        run_root=f"{workspace_root}/{materialized_runtime.workspace_relative_path(materialized_runtime.run_root)}",
        codex_home=f"{workspace_root}/{materialized_runtime.workspace_relative_path(materialized_runtime.codex_home)}",
        mounted_skills_dir=(
            f"{workspace_root}/{materialized_runtime.workspace_relative_path(materialized_runtime.mounted_skills_dir)}"
        ),
        prompt_path=f"{workspace_root}/{materialized_runtime.workspace_relative_path(materialized_runtime.prompt_path)}",
        result_path=f"{workspace_root}/{materialized_runtime.workspace_relative_path(materialized_runtime.result_path)}",
    )


async def _stage_materialized_runtime(*, environment, materialized_runtime: MaterializedRuntime) -> None:
    for path in _runtime_files_to_stage(materialized_runtime):
        await environment.write_file(
            materialized_runtime.workspace_relative_path(path),
            path.read_bytes(),
        )
    remote_paths = _build_environment_runtime_paths(
        environment=environment,
        materialized_runtime=materialized_runtime,
    )
    await environment.write_file(
        materialized_runtime.workspace_relative_path(materialized_runtime.agents_path),
        _build_remote_agents_content(
            materialized_runtime=materialized_runtime,
            remote_paths=remote_paths,
        ),
    )


def _runtime_files_to_stage(materialized_runtime: MaterializedRuntime) -> list[Path]:
    skill_files = sorted(
        path for path in materialized_runtime.mounted_skills_dir.rglob("*") if path.is_file()
    )
    return [
        materialized_runtime.config_path,
        *skill_files,
        materialized_runtime.runtime_spec_path,
    ]


def _build_remote_agents_content(
    *,
    materialized_runtime: MaterializedRuntime,
    remote_paths: EnvironmentRuntimePaths,
) -> str:
    agents_text = materialized_runtime.agents_path.read_text(encoding="utf-8")
    replacements = [
        (str(materialized_runtime.mounted_skills_dir), remote_paths.mounted_skills_dir),
        (str(materialized_runtime.codex_home), remote_paths.codex_home),
        (str(materialized_runtime.run_root), remote_paths.run_root),
        (str(materialized_runtime.workspace_root), remote_paths.workspace_root),
    ]
    rewritten = agents_text
    for source, target in replacements:
        rewritten = rewritten.replace(source, target)
    return rewritten


def _build_codex_command(
    *,
    remote_paths: EnvironmentRuntimePaths,
    resume_session_id: str | None = None,
) -> str:
    if resume_session_id:
        codex_invocation = (
            f"cd {shlex.quote(remote_paths.workspace_root)} && "
            f"codex exec resume {shlex.quote(resume_session_id)} \"$prompt\""
        )
    else:
        codex_invocation = (
            'codex exec "$prompt" '
            f"--cd {shlex.quote(remote_paths.workspace_root)}"
        )

    result_path = shlex.quote(remote_paths.result_path)
    result_detected_event = json.dumps({
        "type": "result.file.detected",
        "path": remote_paths.result_path,
    })
    forced_termination_event = json.dumps({
        "type": "codex.process.terminated_after_result",
        "path": remote_paths.result_path,
        "signal": "TERM",
    })

    return (
        f"export CODEX_HOME={shlex.quote(remote_paths.codex_home)} && "
        f"export HOME={shlex.quote(remote_paths.codex_home)} && "
        "status=0; "
        f'prompt="$(cat {shlex.quote(remote_paths.prompt_path)})" || status=$?; '
        'if [ "$status" -eq 0 ]; then '
        'tmp_dir="$(mktemp -d)"; '
        'stdout_pipe="$tmp_dir/stdout.pipe"; '
        'stderr_pipe="$tmp_dir/stderr.pipe"; '
        'mkfifo "$stdout_pipe" "$stderr_pipe" || status=$?; '
        'if [ "$status" -eq 0 ]; then '
        "( "
        f"{codex_invocation} --json "
        "--dangerously-bypass-approvals-and-sandbox "
        "--skip-git-repo-check "
        ' ) >"$stdout_pipe" 2>"$stderr_pipe" & '
        'codex_pid=$!; '
        'cat "$stdout_pipe" & stdout_pid=$!; '
        'cat "$stderr_pipe" >&2 & stderr_pid=$!; '
        "result_detected=0; "
        "forced_termination=0; "
        'while kill -0 "$codex_pid" 2>/dev/null; do '
        f'if [ -s {result_path} ]; then '
        "result_detected=1; "
        f"printf '%s\\n' {shlex.quote(result_detected_event)}; "
        "sleep 3; "
        'if kill -0 "$codex_pid" 2>/dev/null; then '
        "forced_termination=1; "
        'kill "$codex_pid" 2>/dev/null || true; '
        "sleep 2; "
        'if kill -0 "$codex_pid" 2>/dev/null; then kill -9 "$codex_pid" 2>/dev/null || true; fi; '
        "fi; "
        "break; "
        "fi; "
        "sleep 1; "
        "done; "
        'wait "$codex_pid" 2>/dev/null; '
        'status=$?; '
        'wait "$stdout_pid" 2>/dev/null || true; '
        'wait "$stderr_pid" 2>/dev/null || true; '
        'if [ "$forced_termination" -eq 1 ]; then '
        f"printf '%s\\n' {shlex.quote(forced_termination_event)}; "
        "fi; "
        f'if [ "$result_detected" -eq 1 ] && [ -s {result_path} ]; then status=0; fi; '
        'rm -rf "$tmp_dir"; '
        "fi; "
        "fi; "
        "printf '{\"type\":\"codex.exit\",\"exit_code\":%s}\\n' \"$status\"; "
        'exit "$status"'
    )


async def _bootstrap_codex_login(*, environment, remote_paths: EnvironmentRuntimePaths, api_key: str | None) -> None:
    if not api_key:
        return

    remote_api_key_path = f"{remote_paths.run_root}/.codex-api-key"
    await environment.write_file(
        f"{Path(remote_paths.run_root).relative_to(remote_paths.workspace_root)}/.codex-api-key",
        api_key,
    )
    command = (
        f"export CODEX_HOME={shlex.quote(remote_paths.codex_home)} && "
        f"export HOME={shlex.quote(remote_paths.codex_home)} && "
        f"chmod 600 {shlex.quote(remote_api_key_path)} && "
        f"cat {shlex.quote(remote_api_key_path)} | codex login --with-api-key; "
        'status=$?; '
        f"rm -f {shlex.quote(remote_api_key_path)}; "
        'exit "$status"'
    )
    result = await environment.run_command(command)
    if result.exit_code != 0:
        detail = result.stderr or result.stdout or f"exit code {result.exit_code}"
        raise RuntimeError(f"Codex login failed: {detail}")


async def _consume_stream_text(
    *,
    buffer: str,
    text: str,
    stream: str,
    on_event: EventHandler,
    stderr_buffer: str = "",
) -> tuple[str, int | None]:
    pending = buffer + text
    exit_code: int | None = None
    while "\n" in pending:
        line, pending = pending.split("\n", 1)
        if not line:
            continue
        event = parse_codex_jsonl_line(line, stream=stream)
        if event.name == "codex.exit" and stderr_buffer:
            await _emit_event(parse_codex_jsonl_line(stderr_buffer, stream="stderr"), on_event)
        await _emit_event(event, on_event)
        if event.name == "codex.exit":
            payload_exit_code = event.payload.get("exit_code")
            if isinstance(payload_exit_code, int):
                exit_code = payload_exit_code
    return pending, exit_code


async def _flush_buffer(buffer: str, stream: str, on_event: EventHandler) -> int | None:
    if buffer:
        event = parse_codex_jsonl_line(buffer, stream=stream)
        await _emit_event(event, on_event)
        payload_exit_code = event.payload.get("exit_code")
        if event.name == "codex.exit" and isinstance(payload_exit_code, int):
            return payload_exit_code
    return None


async def _emit_event(event: NormalizedEvent, on_event: EventHandler) -> None:
    maybe_awaitable = on_event(event)
    if inspect.isawaitable(maybe_awaitable):
        await maybe_awaitable

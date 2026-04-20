from __future__ import annotations

import inspect
import shlex
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable

from .codex_events import NormalizedEvent, parse_codex_jsonl_line
from .materializer import MaterializedRuntime


EventHandler = Callable[[NormalizedEvent], object | Awaitable[object]]


@dataclass(frozen=True)
class EnvironmentRuntimePaths:
    workspace_root: str
    codex_home: str


@dataclass(frozen=True)
class CodexExecutionResult:
    command: str
    remote_workspace_root: str
    remote_codex_home: str
    jsonl_path: Path
    stderr_path: Path


async def run_codex(*, environment, materialized_runtime: MaterializedRuntime, prompt: str, on_event: EventHandler) -> CodexExecutionResult:
    remote_paths = _build_environment_runtime_paths(
        environment=environment,
        materialized_runtime=materialized_runtime,
    )
    await _stage_materialized_runtime(environment=environment, materialized_runtime=materialized_runtime)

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

    command = _build_codex_command(remote_paths=remote_paths, prompt=prompt)

    async for chunk in environment.run_command_streaming(command):
        if chunk.stream == "stderr":
            raw_stderr_parts.append(chunk.text)
            stderr_buffer = await _consume_stream_text(
                buffer=stderr_buffer,
                text=chunk.text,
                on_event=on_event,
            )
            continue

        raw_stdout_parts.append(chunk.text)
        stdout_buffer = await _consume_stream_text(
            buffer=stdout_buffer,
            text=chunk.text,
            on_event=on_event,
        )

    await _flush_buffer(stdout_buffer, on_event)
    await _flush_buffer(stderr_buffer, on_event)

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
        jsonl_path=materialized_runtime.codex_jsonl_path,
        stderr_path=materialized_runtime.codex_stderr_path,
    )


def _build_environment_runtime_paths(*, environment, materialized_runtime: MaterializedRuntime) -> EnvironmentRuntimePaths:
    workspace_root = environment.working_dir.rstrip("/") or "/"
    return EnvironmentRuntimePaths(
        workspace_root=workspace_root,
        codex_home=f"{workspace_root}/{materialized_runtime.workspace_relative_path(materialized_runtime.codex_home)}",
    )


async def _stage_materialized_runtime(*, environment, materialized_runtime: MaterializedRuntime) -> None:
    for path in _runtime_files_to_stage(materialized_runtime):
        await environment.write_file(
            materialized_runtime.workspace_relative_path(path),
            path.read_text(encoding="utf-8"),
        )


def _runtime_files_to_stage(materialized_runtime: MaterializedRuntime) -> list[Path]:
    skill_files = sorted(
        path for path in materialized_runtime.mounted_skills_dir.rglob("*") if path.is_file()
    )
    plugin_files = sorted(
        path for path in materialized_runtime.mounted_plugins_dir.rglob("*") if path.is_file()
    )
    return [
        materialized_runtime.config_path,
        *skill_files,
        *plugin_files,
        materialized_runtime.runtime_spec_path,
        materialized_runtime.agents_path,
    ]


def _build_codex_command(*, remote_paths: EnvironmentRuntimePaths, prompt: str) -> str:
    return (
        f"export CODEX_HOME={shlex.quote(remote_paths.codex_home)} && "
        f"export HOME={shlex.quote(remote_paths.codex_home)} && "
        f"codex exec --json --cd {shlex.quote(remote_paths.workspace_root)} {shlex.quote(prompt)}"
    )


async def _consume_stream_text(*, buffer: str, text: str, on_event: EventHandler) -> str:
    pending = buffer + text
    while "\n" in pending:
        line, pending = pending.split("\n", 1)
        if not line:
            continue
        await _emit_event(parse_codex_jsonl_line(line), on_event)
    return pending


async def _flush_buffer(buffer: str, on_event: EventHandler) -> None:
    if buffer:
        await _emit_event(parse_codex_jsonl_line(buffer), on_event)


async def _emit_event(event: NormalizedEvent, on_event: EventHandler) -> None:
    maybe_awaitable = on_event(event)
    if inspect.isawaitable(maybe_awaitable):
        await maybe_awaitable

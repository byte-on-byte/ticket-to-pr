from __future__ import annotations

from pathlib import Path

import pytest

from src.environments.types import StreamChunk
from src.runtime.codex_events import parse_codex_jsonl_line
from src.runtime.codex_executor import run_codex
from src.runtime.materializer import MaterializedRuntime


def test_parse_codex_jsonl_line_reads_structured_event():
    event = parse_codex_jsonl_line('{"type":"turn.started","turn_id":"turn_1"}')

    assert event.name == "turn.started"
    assert event.level == "info"
    assert event.payload["turn_id"] == "turn_1"


def test_parse_codex_jsonl_line_marks_non_json_as_stderr():
    event = parse_codex_jsonl_line("warning: migration skipped")

    assert event.name == "stderr.line"
    assert event.level == "warn"
    assert event.payload == {"text": "warning: migration skipped"}


@pytest.mark.asyncio
async def test_run_codex_stages_runtime_streams_events_and_captures_artifacts(tmp_path: Path):
    materialized_runtime = _build_materialized_runtime(tmp_path)
    environment = FakeStreamingEnvironment(
        working_dir="/remote/workspace",
        chunks=[
            StreamChunk(
                text='{"type":"turn.started","turn_id":"turn_1"}\n{"type":"turn.prog',
                stream="stdout",
            ),
            StreamChunk(
                text='ress","done":1}\n{"type":"turn.completed","turn_id":"turn_1"}\n',
                stream="stdout",
            ),
            StreamChunk(text="warning: migration", stream="stderr"),
            StreamChunk(text=" skipped\nfinal warning without newline", stream="stderr"),
        ],
    )
    observed_events = []

    result = await run_codex(
        environment=environment,
        materialized_runtime=materialized_runtime,
        prompt="Implement Task 4",
        on_event=observed_events.append,
    )

    assert [event.name for event in observed_events] == [
        "turn.started",
        "turn.progress",
        "turn.completed",
        "stderr.line",
        "stderr.line",
    ]
    assert observed_events[0].payload["turn_id"] == "turn_1"
    assert observed_events[1].payload["done"] == 1
    assert observed_events[3].level == "warn"
    assert observed_events[3].payload["text"] == "warning: migration skipped"
    assert observed_events[4].payload["text"] == "final warning without newline"

    assert materialized_runtime.prompt_path.read_text(encoding="utf-8") == "Implement Task 4"
    assert materialized_runtime.codex_jsonl_path.read_text(encoding="utf-8") == (
        '{"type":"turn.started","turn_id":"turn_1"}\n'
        '{"type":"turn.progress","done":1}\n'
        '{"type":"turn.completed","turn_id":"turn_1"}\n'
    )
    assert materialized_runtime.codex_stderr_path.read_text(encoding="utf-8") == (
        "warning: migration skipped\nfinal warning without newline"
    )

    assert environment.write_calls == [
        (".ttpr/runtime-123/codex-home/config.toml", 'model = "gpt-5-codex"\n'),
        (".ttpr/runtime-123/codex-home/skills/using-superpowers/SKILL.md", "---\n"),
        (".ttpr/runtime-123/codex-home/plugins/github/plugin.json", '{"name":"github"}\n'),
        (".ttpr/runtime-123/artifacts/runtime-spec.json", '{"id":"runtime-123"}\n'),
        ("AGENTS.md", "# Runtime instructions\n"),
        (".ttpr/runtime-123/artifacts/prompt.md", "Implement Task 4"),
        (".ttpr/runtime-123/artifacts/codex-output.jsonl", ""),
        (".ttpr/runtime-123/artifacts/codex-stderr.log", ""),
        (
            ".ttpr/runtime-123/artifacts/codex-output.jsonl",
            '{"type":"turn.started","turn_id":"turn_1"}\n'
            '{"type":"turn.progress","done":1}\n'
            '{"type":"turn.completed","turn_id":"turn_1"}\n',
        ),
        (
            ".ttpr/runtime-123/artifacts/codex-stderr.log",
            "warning: migration skipped\nfinal warning without newline",
        ),
    ]

    assert "export CODEX_HOME=/remote/workspace/.ttpr/runtime-123/codex-home" in result.command
    assert "export HOME=/remote/workspace/.ttpr/runtime-123/codex-home" in result.command
    assert "codex exec --json --cd /remote/workspace 'Implement Task 4'" in result.command
    assert environment.commands == [result.command]
    assert result.remote_workspace_root == "/remote/workspace"
    assert result.remote_codex_home == "/remote/workspace/.ttpr/runtime-123/codex-home"
    assert result.jsonl_path == materialized_runtime.codex_jsonl_path
    assert result.stderr_path == materialized_runtime.codex_stderr_path


def _build_materialized_runtime(tmp_path: Path) -> MaterializedRuntime:
    workspace_root = tmp_path / "workspace"
    run_root = workspace_root / ".ttpr" / "runtime-123"
    codex_home = run_root / "codex-home"
    artifacts_dir = run_root / "artifacts"
    skills_dir = codex_home / "skills"
    plugins_dir = codex_home / "plugins"
    config_path = codex_home / "config.toml"
    agents_path = workspace_root / "AGENTS.md"
    runtime_spec_path = artifacts_dir / "runtime-spec.json"
    prompt_path = artifacts_dir / "prompt.md"
    jsonl_path = artifacts_dir / "codex-output.jsonl"
    stderr_path = artifacts_dir / "codex-stderr.log"

    for directory in (skills_dir / "using-superpowers", plugins_dir / "github", artifacts_dir):
        directory.mkdir(parents=True, exist_ok=True)

    config_path.write_text('model = "gpt-5-codex"\n', encoding="utf-8")
    (skills_dir / "using-superpowers" / "SKILL.md").write_text("---\n", encoding="utf-8")
    (plugins_dir / "github" / "plugin.json").write_text('{"name":"github"}\n', encoding="utf-8")
    runtime_spec_path.write_text('{"id":"runtime-123"}\n', encoding="utf-8")
    agents_path.write_text("# Runtime instructions\n", encoding="utf-8")

    return MaterializedRuntime(
        workspace_root=workspace_root,
        run_root=run_root,
        codex_home=codex_home,
        artifacts_dir=artifacts_dir,
        mounted_skills_dir=skills_dir,
        mounted_plugins_dir=plugins_dir,
        prompt_path=prompt_path,
        config_path=config_path,
        agents_path=agents_path,
        runtime_spec_path=runtime_spec_path,
        codex_jsonl_path=jsonl_path,
        codex_stderr_path=stderr_path,
    )


class FakeStreamingEnvironment:
    def __init__(self, *, working_dir: str, chunks: list[StreamChunk]) -> None:
        self.working_dir = working_dir
        self._chunks = chunks
        self.commands: list[str] = []
        self.write_calls: list[tuple[str, str]] = []

    async def run_command_streaming(self, cmd: str, timeout: int = 1800):
        self.commands.append(cmd)
        for chunk in self._chunks:
            yield chunk

    async def write_file(self, path: str, content: str) -> None:
        self.write_calls.append((path, content))

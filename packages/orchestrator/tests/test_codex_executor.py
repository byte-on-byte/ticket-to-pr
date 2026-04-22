from __future__ import annotations

from pathlib import Path

import pytest

from src.environments.types import CommandResult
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


def test_parse_codex_jsonl_line_preserves_stdout_provenance_when_requested():
    event = parse_codex_jsonl_line("plain progress line", stream="stdout")

    assert event.name == "stdout.line"
    assert event.level == "info"
    assert event.payload == {"text": "plain progress line"}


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
            StreamChunk(text='{"type":"codex.exit","exit_code":0}\n', stream="stdout"),
        ],
    )
    observed_events = []
    prompt = "Implement Task 4 with remote staging"

    result = await run_codex(
        environment=environment,
        materialized_runtime=materialized_runtime,
        prompt=prompt,
        on_event=observed_events.append,
    )

    assert [event.name for event in observed_events] == [
        "codex.command.started",
        "turn.started",
        "turn.progress",
        "turn.completed",
        "stderr.line",
        "stderr.line",
        "codex.exit",
    ]
    assert observed_events[0].payload["command"] == result.command
    assert observed_events[1].payload["turn_id"] == "turn_1"
    assert observed_events[2].payload["done"] == 1
    assert observed_events[4].level == "warn"
    assert observed_events[4].payload["text"] == "warning: migration skipped"
    assert observed_events[5].payload["text"] == "final warning without newline"
    assert observed_events[6].payload["exit_code"] == 0

    assert materialized_runtime.prompt_path.read_text(encoding="utf-8") == prompt
    assert materialized_runtime.codex_jsonl_path.read_text(encoding="utf-8") == (
        '{"type":"turn.started","turn_id":"turn_1"}\n'
        '{"type":"turn.progress","done":1}\n'
        '{"type":"turn.completed","turn_id":"turn_1"}\n'
        '{"type":"codex.exit","exit_code":0}\n'
    )
    assert materialized_runtime.codex_stderr_path.read_text(encoding="utf-8") == (
        "warning: migration skipped\nfinal warning without newline"
    )

    expected_remote_agents = (
        "# Run Instructions\n\n"
        "Mounted skills:\n"
        "- using-superpowers: /remote/workspace/.ttpr/runtime-123/codex-home/skills/using-superpowers\n"
    )
    assert environment.write_calls == [
        (".ttpr/runtime-123/codex-home/config.toml", b'model = "gpt-5-codex"\n'),
        (".ttpr/runtime-123/codex-home/skills/using-superpowers/SKILL.md", b"---\n"),
        (".ttpr/runtime-123/artifacts/runtime-spec.json", b'{"id":"runtime-123"}\n'),
        ("AGENTS.md", expected_remote_agents),
        (".ttpr/runtime-123/artifacts/prompt.md", prompt),
        (".ttpr/runtime-123/artifacts/codex-output.jsonl", ""),
        (".ttpr/runtime-123/artifacts/codex-stderr.log", ""),
        (
            ".ttpr/runtime-123/artifacts/codex-output.jsonl",
            '{"type":"turn.started","turn_id":"turn_1"}\n'
            '{"type":"turn.progress","done":1}\n'
            '{"type":"turn.completed","turn_id":"turn_1"}\n'
            '{"type":"codex.exit","exit_code":0}\n',
        ),
        (
            ".ttpr/runtime-123/artifacts/codex-stderr.log",
            "warning: migration skipped\nfinal warning without newline",
        ),
    ]

    assert "export CODEX_HOME=/remote/workspace/.ttpr/runtime-123/codex-home" in result.command
    assert "export HOME=/remote/workspace/.ttpr/runtime-123/codex-home" in result.command
    assert "--dangerously-bypass-approvals-and-sandbox" in result.command
    assert "--skip-git-repo-check" in result.command
    assert 'prompt="$(cat /remote/workspace/.ttpr/runtime-123/artifacts/prompt.md)"' in result.command
    assert 'codex exec "$prompt" --cd /remote/workspace --json' in result.command
    assert 'if [ -s /remote/workspace/.ttpr/runtime-123/artifacts/result.json ]; then' in result.command
    assert '"type": "result.file.detected"' in result.command
    assert '"type": "codex.process.terminated_after_result"' in result.command
    assert prompt not in result.command
    assert environment.commands == [result.command]
    assert result.remote_workspace_root == "/remote/workspace"
    assert result.remote_codex_home == "/remote/workspace/.ttpr/runtime-123/codex-home"
    assert result.exit_code == 0
    assert result.succeeded is True
    assert result.jsonl_path == materialized_runtime.codex_jsonl_path
    assert result.stderr_path == materialized_runtime.codex_stderr_path


@pytest.mark.asyncio
async def test_run_codex_reports_nonzero_exit_code_from_synthetic_completion_event(tmp_path: Path):
    materialized_runtime = _build_materialized_runtime(tmp_path)
    environment = FakeStreamingEnvironment(
        working_dir="/remote/workspace",
        chunks=[
            StreamChunk(text='{"type":"turn.started","turn_id":"turn_9"}\n', stream="stdout"),
            StreamChunk(text='{"type":"codex.exit","exit_code":23}\n', stream="stdout"),
        ],
    )
    observed_events = []

    result = await run_codex(
        environment=environment,
        materialized_runtime=materialized_runtime,
        prompt="Failing run",
        on_event=observed_events.append,
    )

    assert [event.name for event in observed_events] == ["codex.command.started", "turn.started", "codex.exit"]
    assert result.exit_code == 23
    assert result.succeeded is False
    assert materialized_runtime.codex_jsonl_path.read_text(encoding="utf-8") == (
        '{"type":"turn.started","turn_id":"turn_9"}\n'
        '{"type":"codex.exit","exit_code":23}\n'
    )


@pytest.mark.asyncio
async def test_run_codex_uses_exec_resume_when_resume_session_id_is_provided(tmp_path: Path):
    materialized_runtime = _build_materialized_runtime(tmp_path)
    environment = FakeStreamingEnvironment(
        working_dir="/remote/workspace",
        chunks=[StreamChunk(text='{"type":"codex.exit","exit_code":0}\n', stream="stdout")],
    )

    result = await run_codex(
        environment=environment,
        materialized_runtime=materialized_runtime,
        prompt="Continue after user input",
        resume_session_id="sess-123",
        on_event=lambda _event: None,
    )

    assert 'cd /remote/workspace && codex exec resume sess-123 "$prompt" --json' in result.command
    assert "--cd /remote/workspace" not in result.command
    assert result.succeeded is True


@pytest.mark.asyncio
async def test_run_codex_bootstraps_login_with_isolated_runtime_home(tmp_path: Path):
    materialized_runtime = _build_materialized_runtime(tmp_path)
    environment = FakeStreamingEnvironment(
        working_dir="/remote/workspace",
        chunks=[StreamChunk(text='{"type":"codex.exit","exit_code":0}\n', stream="stdout")],
    )

    result = await run_codex(
        environment=environment,
        materialized_runtime=materialized_runtime,
        prompt="Authenticated run",
        api_key="sk-test-123",
        on_event=lambda _event: None,
    )

    assert len(environment.run_commands) == 1
    assert "export CODEX_HOME=/remote/workspace/.ttpr/runtime-123/codex-home" in environment.run_commands[0]
    assert "export HOME=/remote/workspace/.ttpr/runtime-123/codex-home" in environment.run_commands[0]
    assert "codex login --with-api-key" in environment.run_commands[0]
    assert "sk-test-123" not in environment.run_commands[0]
    assert (".ttpr/runtime-123/.codex-api-key", "sk-test-123") in environment.write_calls
    assert len(environment.commands) == 1
    assert result.succeeded is True


@pytest.mark.asyncio
async def test_run_codex_raises_when_login_bootstrap_fails(tmp_path: Path):
    materialized_runtime = _build_materialized_runtime(tmp_path)
    environment = FakeStreamingEnvironment(
        working_dir="/remote/workspace",
        chunks=[StreamChunk(text='{"type":"codex.exit","exit_code":0}\n', stream="stdout")],
        login_result=CommandResult(stdout="", stderr="login failed", exit_code=7),
    )

    with pytest.raises(RuntimeError, match="Codex login failed"):
        await run_codex(
            environment=environment,
            materialized_runtime=materialized_runtime,
            prompt="Authenticated run",
            api_key="sk-test-123",
            on_event=lambda _event: None,
        )

    assert len(environment.run_commands) == 1
    assert environment.commands == []


@pytest.mark.asyncio
async def test_run_codex_stages_binary_skill_assets_without_utf8_decode(tmp_path: Path):
    materialized_runtime = _build_materialized_runtime(tmp_path)
    binary_asset = materialized_runtime.mounted_skills_dir / "using-superpowers" / "icon.png"
    binary_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
    binary_asset.write_bytes(binary_bytes)
    environment = FakeStreamingEnvironment(
        working_dir="/remote/workspace",
        chunks=[StreamChunk(text='{"type":"codex.exit","exit_code":0}\n', stream="stdout")],
    )

    result = await run_codex(
        environment=environment,
        materialized_runtime=materialized_runtime,
        prompt="Binary-safe staging",
        on_event=lambda _event: None,
    )

    assert result.succeeded is True
    assert (
        ".ttpr/runtime-123/codex-home/skills/using-superpowers/icon.png",
        binary_bytes,
    ) in environment.write_calls


def _build_materialized_runtime(tmp_path: Path) -> MaterializedRuntime:
    workspace_root = tmp_path / "workspace"
    run_root = workspace_root / ".ttpr" / "runtime-123"
    codex_home = run_root / "codex-home"
    artifacts_dir = run_root / "artifacts"
    skills_dir = codex_home / "skills"
    config_path = codex_home / "config.toml"
    agents_path = workspace_root / "AGENTS.md"
    runtime_spec_path = artifacts_dir / "runtime-spec.json"
    prompt_path = artifacts_dir / "prompt.md"
    result_path = artifacts_dir / "result.json"
    jsonl_path = artifacts_dir / "codex-output.jsonl"
    stderr_path = artifacts_dir / "codex-stderr.log"

    for directory in (skills_dir / "using-superpowers", artifacts_dir):
        directory.mkdir(parents=True, exist_ok=True)

    config_path.write_text('model = "gpt-5-codex"\n', encoding="utf-8")
    (skills_dir / "using-superpowers" / "SKILL.md").write_text("---\n", encoding="utf-8")
    runtime_spec_path.write_text('{"id":"runtime-123"}\n', encoding="utf-8")
    agents_path.write_text(
        "# Run Instructions\n\n"
        "Mounted skills:\n"
        f"- using-superpowers: {skills_dir / 'using-superpowers'}\n",
        encoding="utf-8",
    )

    return MaterializedRuntime(
        workspace_root=workspace_root,
        run_root=run_root,
        codex_home=codex_home,
        artifacts_dir=artifacts_dir,
        mounted_skills_dir=skills_dir,
        prompt_path=prompt_path,
        config_path=config_path,
        agents_path=agents_path,
        runtime_spec_path=runtime_spec_path,
        result_path=result_path,
        codex_jsonl_path=jsonl_path,
        codex_stderr_path=stderr_path,
    )


class FakeStreamingEnvironment:
    def __init__(
        self,
        *,
        working_dir: str,
        chunks: list[StreamChunk],
        login_result: CommandResult | None = None,
    ) -> None:
        self.working_dir = working_dir
        self._chunks = chunks
        self.commands: list[str] = []
        self.run_commands: list[str] = []
        self.write_calls: list[tuple[str, str | bytes]] = []
        self._login_result = login_result or CommandResult(stdout="", stderr="", exit_code=0)

    async def run_command(self, cmd: str, timeout: int = 300) -> CommandResult:
        self.run_commands.append(cmd)
        return self._login_result

    async def run_command_streaming(self, cmd: str, timeout: int = 1800):
        self.commands.append(cmd)
        for chunk in self._chunks:
            yield chunk

    async def write_file(self, path: str, content: str | bytes) -> None:
        self.write_calls.append((path, content))

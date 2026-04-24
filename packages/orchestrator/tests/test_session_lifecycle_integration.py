from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from src.environments.types import CommandResult
from src.environments.types import StreamChunk
from src.runtime.catalog import RuntimeCatalog


class FakePhase1Environment:
    def __init__(self, working_dir: str) -> None:
        self._working_dir = working_dir
        self.write_calls: list[tuple[str, str | bytes]] = []
        self.result_files: dict[str, str] = {}

    @property
    def working_dir(self) -> str:
        return self._working_dir

    async def write_file(self, path: str, content: str | bytes) -> None:
        self.write_calls.append((path, content))

    async def read_file(self, path: str) -> str:
        if path in self.result_files:
            return self.result_files[path]
        if path.endswith("/artifacts/result.json"):
            return json.dumps({"outcome": "resolved", "response": "done"})
        raise RuntimeError(f"path '{self._working_dir}/{path}' does not exist")

    async def run_command(self, _cmd: str, timeout: int = 300) -> CommandResult:
        return CommandResult(stdout="", stderr="", exit_code=0)

    async def run_command_streaming(self, _cmd: str, timeout: int = 1800):
        yield StreamChunk(text='{"type":"turn.started","turn_id":"turn-1"}\n', stream="stdout")
        yield StreamChunk(text='{"type":"codex.exit","exit_code":0}\n', stream="stdout")


@pytest.mark.asyncio
async def test_run_phase1_runtime_persists_runtime_spec_and_events(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from src.workflows.control_plane import run_phase1_runtime

    codex_home = tmp_path / "codex-home-template"
    (codex_home / "skills").mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr("src.workflows.control_plane.settings.codex_home_template", str(codex_home))

    db_session = AsyncMock()
    catalog = RuntimeCatalog.from_paths(skills_dir=codex_home / "skills")
    environment = FakePhase1Environment(str(tmp_path / "workspace"))

    async def fake_load_runtime_profile(_db_session, *, tenant_id: str, runtime_profile_id: str | None):
        assert tenant_id == "tenant-1"
        assert runtime_profile_id is None
        return {
            "id": "profile-1",
            "runtimeProfileId": "profile-1",
            "model": "gpt-5-codex",
            "skillBundles": [],
        }

    monkeypatch.setattr(
        "src.workflows.control_plane.load_runtime_profile",
        fake_load_runtime_profile,
    )
    monkeypatch.setattr(
        "src.workflows.control_plane.CredentialReader.get_credentials",
        AsyncMock(return_value=None),
    )

    streamed_chunks: list[StreamChunk] = []

    async def capture_chunk(chunk: StreamChunk) -> None:
        streamed_chunks.append(chunk)

    result = await run_phase1_runtime(
        job_data={
            "runId": "11111111-1111-1111-1111-111111111111",
            "sessionId": "22222222-2222-2222-2222-222222222222",
            "tenantId": "tenant-1",
            "environmentBackend": "local",
            "environmentConfig": {},
            "agentCredentials": {},
        },
        environment=environment,
        db_session=db_session,
        catalog=catalog,
        prompt="Implement the fix and write _result.json",
        attempt=0,
        on_chunk=capture_chunk,
    )

    assert result.runtime_spec.id
    assert result.event_stats["captured"] == 3
    assert result.event_stats["persisted"] == 3
    assert result.event_stats["lastSequence"] == 3
    assert "runtime-spec" in result.artifact_keys
    assert "codex-output" in result.artifact_keys
    assert "outcome" in result.artifact_keys
    assert "result" in result.artifact_keys
    assert streamed_chunks[0].text == "[Agent]"
    assert "codex exec" in streamed_chunks[1].text


@pytest.mark.asyncio
async def test_run_phase1_runtime_surfaces_result_detection_events(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from src.workflows.control_plane import run_phase1_runtime

    codex_home = tmp_path / "codex-home-template"
    (codex_home / "skills").mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr("src.workflows.control_plane.settings.codex_home_template", str(codex_home))

    class ResultAwareEnvironment(FakePhase1Environment):
        async def run_command_streaming(self, _cmd: str, timeout: int = 1800):
            yield StreamChunk(text='{"type":"result.file.detected","path":"/remote/workspace/.ttpr/runtime-123/artifacts/result.json"}\n', stream="stdout")
            yield StreamChunk(text='{"type":"codex.process.terminated_after_result","signal":"TERM","path":"/remote/workspace/.ttpr/runtime-123/artifacts/result.json"}\n', stream="stdout")
            yield StreamChunk(text='{"type":"codex.exit","exit_code":0}\n', stream="stdout")

    db_session = AsyncMock()
    catalog = RuntimeCatalog.from_paths(skills_dir=codex_home / "skills")
    environment = ResultAwareEnvironment(str(tmp_path / "workspace"))

    async def fake_load_runtime_profile(_db_session, *, tenant_id: str, runtime_profile_id: str | None):
        assert tenant_id == "tenant-1"
        assert runtime_profile_id is None
        return {
            "id": "profile-1",
            "runtimeProfileId": "profile-1",
            "model": "gpt-5-codex",
            "skillBundles": [],
        }

    monkeypatch.setattr(
        "src.workflows.control_plane.load_runtime_profile",
        fake_load_runtime_profile,
    )
    monkeypatch.setattr(
        "src.workflows.control_plane.CredentialReader.get_credentials",
        AsyncMock(return_value=None),
    )

    streamed_chunks: list[StreamChunk] = []

    async def capture_chunk(chunk: StreamChunk) -> None:
        streamed_chunks.append(chunk)

    await run_phase1_runtime(
        job_data={
            "runId": "55555555-5555-5555-5555-555555555555",
            "sessionId": "66666666-6666-6666-6666-666666666666",
            "tenantId": "tenant-1",
            "environmentBackend": "local",
            "environmentConfig": {},
            "agentCredentials": {},
        },
        environment=environment,
        db_session=db_session,
        catalog=catalog,
        prompt="Answer the question and write _result.json",
        attempt=0,
        on_chunk=capture_chunk,
    )

    assert streamed_chunks[0].text == "[Agent]"
    assert "codex exec" in streamed_chunks[1].text
    assert [chunk.text for chunk in streamed_chunks[2:]] == [
        "[Agent]",
        "  result file detected at /remote/workspace/.ttpr/runtime-123/artifacts/result.json",
        "[Agent]",
        "  Codex process terminated after result was written (TERM)",
    ]


@pytest.mark.asyncio
async def test_run_phase1_runtime_cleans_up_ephemeral_workspace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from src.workflows.control_plane import run_phase1_runtime

    codex_home = tmp_path / "codex-home-template"
    (codex_home / "skills").mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr("src.workflows.control_plane.settings.codex_home_template", str(codex_home))

    ephemeral_workspace = tmp_path / "phase1-workspace"
    monkeypatch.setattr(
        "src.workflows.control_plane.tempfile.mkdtemp",
        lambda prefix: str(ephemeral_workspace),
    )

    db_session = AsyncMock()
    catalog = RuntimeCatalog.from_paths(skills_dir=codex_home / "skills")
    environment = FakePhase1Environment(str(tmp_path / "remote-workspace"))

    async def fake_load_runtime_profile(_db_session, *, tenant_id: str, runtime_profile_id: str | None):
        assert tenant_id == "tenant-1"
        assert runtime_profile_id is None
        return {
            "id": "profile-1",
            "runtimeProfileId": "profile-1",
            "model": "gpt-5-codex",
            "skillBundles": [],
        }

    monkeypatch.setattr(
        "src.workflows.control_plane.load_runtime_profile",
        fake_load_runtime_profile,
    )

    assert not ephemeral_workspace.exists()


@pytest.mark.asyncio
async def test_run_phase1_runtime_surfaces_codex_auth_failures(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from src.workflows.control_plane import run_phase1_runtime

    codex_home = tmp_path / "codex-home-template"
    (codex_home / "skills").mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr("src.workflows.control_plane.settings.codex_home_template", str(codex_home))

    class AuthFailureEnvironment(FakePhase1Environment):
        async def read_file(self, path: str) -> str:
            raise RuntimeError(f"path '{self._working_dir}/{path}' does not exist")

        async def run_command_streaming(self, _cmd: str, timeout: int = 1800):
            yield StreamChunk(text='{"type":"thread.started","thread_id":"thread-1"}\n', stream="stdout")
            yield StreamChunk(
                text='{"type":"error","message":"unexpected status 401 Unauthorized: Missing bearer or basic authentication in header"}\n',
                stream="stdout",
            )
            yield StreamChunk(text='{"type":"codex.exit","exit_code":1}\n', stream="stdout")

    db_session = AsyncMock()
    catalog = RuntimeCatalog.from_paths(skills_dir=codex_home / "skills")
    environment = AuthFailureEnvironment(str(tmp_path / "workspace"))

    async def fake_load_runtime_profile(_db_session, *, tenant_id: str, runtime_profile_id: str | None):
        assert tenant_id == "tenant-1"
        assert runtime_profile_id is None
        return {
            "id": "profile-1",
            "runtimeProfileId": "profile-1",
            "model": "gpt-5-codex",
            "skillBundles": [],
        }

    monkeypatch.setattr(
        "src.workflows.control_plane.load_runtime_profile",
        fake_load_runtime_profile,
    )
    monkeypatch.setattr(
        "src.workflows.control_plane.CredentialReader.get_credentials",
        AsyncMock(return_value=None),
    )

    result = await run_phase1_runtime(
        job_data={
            "runId": "77777777-7777-7777-7777-777777777777",
            "sessionId": "88888888-8888-8888-8888-888888888888",
            "tenantId": "tenant-1",
            "environmentBackend": "local",
            "environmentConfig": {},
            "agentCredentials": {},
        },
        environment=environment,
        db_session=db_session,
        catalog=catalog,
        prompt="Answer the question and write _result.json",
        attempt=0,
    )

    assert result.outcome["outcome"] == "failed"
    assert "Codex authentication failed" in result.outcome["error"]
    assert result.outcome["classification"] == "config_issue"


@pytest.mark.asyncio
async def test_run_phase1_runtime_uses_absolute_workspace_result_path_in_prompt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from src.workflows.control_plane import run_phase1_runtime

    codex_home = tmp_path / "codex-home-template"
    (codex_home / "skills").mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr("src.workflows.control_plane.settings.codex_home_template", str(codex_home))

    db_session = AsyncMock()
    catalog = RuntimeCatalog.from_paths(skills_dir=codex_home / "skills")
    environment = FakePhase1Environment(str(tmp_path / "workspace"))

    async def fake_load_runtime_profile(_db_session, *, tenant_id: str, runtime_profile_id: str | None):
        assert tenant_id == "tenant-1"
        assert runtime_profile_id is None
        return {
            "id": "profile-1",
            "runtimeProfileId": "profile-1",
            "model": "gpt-5-codex",
            "skillBundles": [],
        }

    monkeypatch.setattr(
        "src.workflows.control_plane.load_runtime_profile",
        fake_load_runtime_profile,
    )
    monkeypatch.setattr(
        "src.workflows.control_plane.CredentialReader.get_credentials",
        AsyncMock(return_value=None),
    )

    await run_phase1_runtime(
        job_data={
            "runId": "99999999-9999-9999-9999-999999999999",
            "sessionId": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "tenantId": "tenant-1",
            "environmentBackend": "local",
            "environmentConfig": {},
            "agentCredentials": {},
        },
        environment=environment,
        db_session=db_session,
        catalog=catalog,
        prompt="Answer the question and write the result file",
        attempt=0,
    )

    prompt_writes = [
        content
        for path, content in environment.write_calls
        if path.endswith("/artifacts/prompt.md") and isinstance(content, str)
    ]
    assert prompt_writes, "expected prompt.md to be staged into the environment"
    assert f"{environment.working_dir}/.ttpr/" in prompt_writes[-1]
    assert "/artifacts/result.json" in prompt_writes[-1]

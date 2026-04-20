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
        self.write_calls: list[tuple[str, str]] = []

    @property
    def working_dir(self) -> str:
        return self._working_dir

    async def write_file(self, path: str, content: str) -> None:
        self.write_calls.append((path, content))

    async def read_file(self, path: str) -> str:
        if path == "_result.json":
            return json.dumps({"outcome": "resolved", "response": "done"})
        raise FileNotFoundError(path)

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
    (codex_home / "plugins").mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr("src.workflows.control_plane.settings.codex_home_template", str(codex_home))

    db_session = AsyncMock()
    catalog = RuntimeCatalog.from_paths(
        skills_dir=codex_home / "skills",
        plugins_dir=codex_home / "plugins",
    )
    environment = FakePhase1Environment(str(tmp_path / "workspace"))

    async def fake_load_runtime_profile(_db_session, *, tenant_id: str, runtime_profile_id: str | None):
        assert tenant_id == "tenant-1"
        assert runtime_profile_id is None
        return {
            "id": "profile-1",
            "runtimeProfileId": "profile-1",
            "model": "gpt-5-codex",
            "skillBundles": [],
            "pluginBundles": [],
        }

    monkeypatch.setattr(
        "src.workflows.control_plane.load_runtime_profile",
        fake_load_runtime_profile,
    )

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
    )

    assert result.runtime_spec.id
    assert result.event_stats["captured"] == 2
    assert result.event_stats["persisted"] == 2
    assert result.event_stats["lastSequence"] == 2
    assert "runtime-spec" in result.artifact_keys
    assert "codex-output" in result.artifact_keys

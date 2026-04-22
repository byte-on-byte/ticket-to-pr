import pytest

from src.pipeline.types import PipelineContext
from src.stages.context_assembly import ContextAssemblyStage


class _FakeCommandResult:
    def __init__(self, stdout: str, exit_code: int = 0):
        self.stdout = stdout
        self.exit_code = exit_code


class _FakeEnvironment:
    def __init__(self) -> None:
        self._files = {
            "acme--web-app/README.md": "# Web App\nImportant user-facing context.",
            "acme--web-app/CLAUDE.md": "Internal coding notes.",
            "acme--web-app/CONTRIBUTING.md": "Contribution rules.",
        }

    async def read_file(self, path: str) -> str:
        if path not in self._files:
            raise FileNotFoundError(path)
        return self._files[path]

    async def run_command(self, command: str) -> _FakeCommandResult:
        assert "find acme--web-app -type f" in command
        return _FakeCommandResult(
            "acme--web-app/src/index.ts\nacme--web-app/src/app.tsx\n"
        )


@pytest.mark.asyncio
async def test_context_assembly_keeps_relevant_files_without_embedding_file_list() -> None:
    stage = ContextAssemblyStage()
    ctx = PipelineContext(
        ticket_id="ticket-123",
        tenant_id="tenant-123",
        target_repos=["acme/web-app"],
    )
    ctx.dev_environment = _FakeEnvironment()

    result = await stage.execute(ctx)

    assert "# Repository: acme/web-app (acme--web-app/)" in result.assembled_context
    assert "## README.md" in result.assembled_context
    assert "Important user-facing context." in result.assembled_context
    assert "## CLAUDE.md" in result.assembled_context
    assert "## CONTRIBUTING.md" in result.assembled_context
    assert "## File structure" not in result.assembled_context
    assert "acme--web-app/src/index.ts" not in result.assembled_context
    assert result.relevant_files == [
        "acme--web-app/src/index.ts",
        "acme--web-app/src/app.tsx",
    ]

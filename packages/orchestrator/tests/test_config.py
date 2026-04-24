from pathlib import Path

from src.config import _discover_env_files


def test_discover_env_files_prefers_local_repo_files(tmp_path: Path) -> None:
    repo_root = tmp_path / "repo"
    orchestrator_root = repo_root / "packages" / "orchestrator"
    ingestion_root = repo_root / "packages" / "ingestion"
    orchestrator_root.mkdir(parents=True, exist_ok=True)
    ingestion_root.mkdir(parents=True, exist_ok=True)
    (repo_root / ".git").write_text("gitdir: .git\n", encoding="utf-8")

    local_env = orchestrator_root / ".env"
    repo_env = repo_root / ".env"
    ingestion_env = ingestion_root / ".env"
    local_env.write_text("ENCRYPTION_KEY=local\n", encoding="utf-8")
    repo_env.write_text("DATABASE_URL=postgresql://repo\n", encoding="utf-8")
    ingestion_env.write_text("SERVICE_BASE_URL=http://localhost:3000\n", encoding="utf-8")

    discovered = _discover_env_files(orchestrator_root)

    assert discovered == (
        local_env,
        repo_env,
        ingestion_env,
    )


def test_discover_env_files_includes_owner_checkout_env_for_worktree(tmp_path: Path) -> None:
    owner_root = tmp_path / "ticket-to-pr"
    owner_orchestrator = owner_root / "packages" / "orchestrator"
    owner_ingestion = owner_root / "packages" / "ingestion"
    owner_orchestrator.mkdir(parents=True, exist_ok=True)
    owner_ingestion.mkdir(parents=True, exist_ok=True)

    owner_orchestrator_env = owner_orchestrator / ".env"
    owner_ingestion_env = owner_ingestion / ".env"
    owner_orchestrator_env.write_text("ENCRYPTION_KEY=owner\n", encoding="utf-8")
    owner_ingestion_env.write_text("SERVICE_BASE_URL=http://owner\n", encoding="utf-8")

    worktree_root = tmp_path / "codex-phase1-runtime"
    worktree_orchestrator = worktree_root / "packages" / "orchestrator"
    worktree_orchestrator.mkdir(parents=True, exist_ok=True)
    (worktree_root / ".git").write_text(
        f"gitdir: {owner_root / '.git' / 'worktrees' / 'codex-phase1-runtime'}\n",
        encoding="utf-8",
    )

    discovered = _discover_env_files(worktree_orchestrator)

    assert owner_orchestrator_env in discovered
    assert owner_ingestion_env in discovered

import json
import pytest
from unittest.mock import patch, MagicMock

from src.services.repo_profiler import (
    generate_profile_for_repo,
    _read_file_truncated,
    _get_directory_tree,
    _detect_project_files,
)


class TestReadFileTruncated:
    def test_reads_existing_file(self, tmp_path):
        f = tmp_path / "test.txt"
        f.write_text("hello world")
        assert _read_file_truncated(f) == "hello world"

    def test_truncates_large_file(self, tmp_path):
        f = tmp_path / "big.txt"
        f.write_text("x" * 10000)
        result = _read_file_truncated(f, max_bytes=100)
        assert len(result) == 100

    def test_missing_file_returns_none(self, tmp_path):
        assert _read_file_truncated(tmp_path / "nope.txt") is None


class TestGetDirectoryTree:
    def test_basic_tree(self, tmp_path):
        (tmp_path / "src").mkdir()
        (tmp_path / "src" / "index.ts").write_text("")
        (tmp_path / "package.json").write_text("")

        tree = _get_directory_tree(tmp_path)
        assert "src/" in tree
        assert "index.ts" in tree
        assert "package.json" in tree

    def test_excludes_git(self, tmp_path):
        (tmp_path / ".git").mkdir()
        (tmp_path / ".git" / "config").write_text("")
        (tmp_path / "src.ts").write_text("")

        tree = _get_directory_tree(tmp_path)
        assert ".git" not in tree
        assert "src.ts" in tree

    def test_respects_max_lines(self, tmp_path):
        for i in range(100):
            (tmp_path / f"file{i}.txt").write_text("")

        tree = _get_directory_tree(tmp_path, max_lines=10)
        lines = tree.strip().split("\n")
        assert len(lines) <= 11  # max_lines + possible truncation message


class TestDetectProjectFiles:
    def test_detects_package_json(self, tmp_path):
        (tmp_path / "package.json").write_text('{"name": "test"}')
        result = _detect_project_files(tmp_path)
        assert "package.json" in result
        assert '"name": "test"' in result["package.json"]

    def test_detects_claude_md(self, tmp_path):
        (tmp_path / "CLAUDE.md").write_text("# Project rules")
        result = _detect_project_files(tmp_path)
        assert "CLAUDE.md" in result

    def test_skips_missing_files(self, tmp_path):
        result = _detect_project_files(tmp_path)
        assert len(result) == 0


class TestGenerateProfileForRepo:
    @pytest.mark.asyncio
    async def test_generate_profile(self, tmp_path):
        """Test profile generation with mocked git clone and LLM response."""
        expected_profile = {
            "purpose": "A test web application",
            "tech_stack": ["TypeScript", "React"],
            "key_directories": {"src": "Source code"},
            "common_issue_types": ["UI bugs"],
            "lint_command": "npm run lint",
            "test_command": "npm test",
            "build_command": "npm run build",
            "entry_points": ["src/index.ts"],
            "has_claude_md": False,
            "claude_md_summary": None,
            "repo_size_estimate": "small",
        }

        mock_response = MagicMock()
        mock_response.choices = [MagicMock()]
        mock_response.choices[0].message.content = json.dumps(expected_profile)

        with patch("src.services.repo_profiler.subprocess.run") as mock_run, \
             patch("src.services.repo_profiler.OpenAIClient") as MockOpenAI, \
             patch("src.services.repo_profiler._detect_project_files") as mock_detect, \
             patch("src.services.repo_profiler._get_directory_tree") as mock_tree:

            mock_run.return_value = MagicMock(returncode=0)
            mock_detect.return_value = {"package.json": '{"name": "test"}'}
            mock_tree.return_value = "src/\n  index.ts"

            mock_client = MagicMock()
            MockOpenAI.return_value = mock_client
            mock_client.chat.completions.create.return_value = mock_response

            profile = await generate_profile_for_repo(
                repo_name="acme/web-app",
                clone_url="https://github.com/acme/web-app.git",
                branch="main",
                auth_token="test-token",
            )

        assert profile["purpose"] == "A test web application"
        assert "TypeScript" in profile["tech_stack"]
        assert profile["lint_command"] == "npm run lint"
        clone_env = mock_run.call_args.kwargs["env"]
        assert clone_env["GIT_CONFIG_KEY_0"] == "http.extraHeader"
        assert "test-token" not in " ".join(mock_run.call_args.args[0])

    @pytest.mark.asyncio
    async def test_clone_failure_raises(self):
        """Test that a clone failure raises RuntimeError."""
        import subprocess

        with patch("src.services.repo_profiler.subprocess.run") as mock_run:
            mock_run.side_effect = subprocess.CalledProcessError(
                128, "git clone", stderr="fatal: repo not found"
            )

            with pytest.raises(RuntimeError, match="Failed to clone"):
                await generate_profile_for_repo(
                    repo_name="acme/missing",
                    clone_url="https://github.com/acme/missing.git",
                    branch="main",
                )

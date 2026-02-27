from __future__ import annotations

from src.config import settings
from src.mcp.error_categories import categorize_error, retry_prompt_for_category
from src.pipeline.types import PipelineContext, PipelineStage
from src.repo_registry.registry import RepoRegistry
from src.shared.logger import logger

SENSITIVE_PATTERNS = [
    ".env",
    "credentials",
    "private_key",
    "secret",
    ".pem",
    "id_rsa",
    ".key",
]

MAX_FILES = 20
MAX_FILE_SIZE_KB = 100

# Auto-generated files exempt from size checks
SKIP_SIZE_CHECK = {
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
    "Cargo.lock",
    "poetry.lock",
    "composer.lock",
    "Gemfile.lock",
}

# Dependency manifest files to watch for unexpected additions
_DEPENDENCY_FILES = {
    "package.json",
    "requirements.txt",
    "pyproject.toml",
    "Cargo.toml",
    "Gemfile",
    "go.mod",
}


class ValidationStage(PipelineStage):
    @property
    def name(self) -> str:
        return "validation"

    async def should_run(self, ctx: PipelineContext) -> bool:
        return any(files for files in ctx.files_changed.values())

    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(stage="validation", ticket_id=ctx.ticket_id)
        session = ctx.sandbox_session

        if not session:
            raise RuntimeError("No sandbox session for validation")

        # Safety checks across all repos
        errors = []
        all_files = [
            f
            for files in ctx.files_changed.values()
            for f in files
        ]

        # Check for sensitive files
        for f in all_files:
            path_lower = f["path"].lower()
            for pattern in SENSITIVE_PATTERNS:
                if pattern in path_lower:
                    errors.append(f"Sensitive file detected: {f['path']}")
                    break

        # Check total file count
        if len(all_files) > MAX_FILES:
            errors.append(
                f"Too many files changed ({len(all_files)}), max is {MAX_FILES}"
            )

        # Check file sizes and binary content
        for f in all_files:
            if f.get("status") == "deleted":
                continue
            filename = f["path"].rsplit("/", 1)[-1]
            content = f.get("content", "")
            size_kb = len(content.encode("utf-8")) / 1024
            if size_kb > MAX_FILE_SIZE_KB and filename not in SKIP_SIZE_CHECK:
                errors.append(
                    f"File too large: {f['path']} ({size_kb:.1f}KB, max {MAX_FILE_SIZE_KB}KB)"
                )
            # Simple binary detection
            if "\x00" in content:
                errors.append(f"Binary content detected: {f['path']}")

        # Check for unexpected new dependency additions
        _check_new_dependencies(all_files, log)
        # Dependency additions are warnings, not blocking errors

        if errors:
            error_msg = "Safety check failures:\n" + "\n".join(f"- {e}" for e in errors)
            ctx.error = error_msg
            log.warning("Safety checks failed", errors=errors)
            return ctx

        # Run lint/test per repo that has changes
        # Reuse registry from context if set, else load fresh
        registry = ctx.repo_registry
        if registry is None:
            registry = RepoRegistry(tenant_id=ctx.tenant_id)
            await registry.load()
            ctx.repo_registry = registry

        for repo_name, files in ctx.files_changed.items():
            if not files:
                continue

            subdir = repo_name.replace("/", "--")
            repo_config = registry.get_repo_config(repo_name) or {}
            lint_cmd = repo_config.get("lint_command")
            test_cmd = repo_config.get("test_command")

            if lint_cmd and not settings.skip_lint:
                log.info("Running lint", repo=repo_name, command=lint_cmd)
                result = await session.run_command(f"cd {subdir} && {lint_cmd}")
                ctx.lint_passed = result.exit_code == 0
                if not ctx.lint_passed:
                    log.warning("Lint failed", repo=repo_name, stderr=result.stderr[:500])
                    if ctx.validation_attempts < settings.max_validation_attempts:
                        ctx.validation_attempts += 1
                        raw_error = f"Lint failed in {repo_name}:\n{result.stdout}\n{result.stderr}"
                        category = categorize_error(raw_error)
                        ctx.error = retry_prompt_for_category(category, raw_error)
                        return ctx
            else:
                if settings.skip_lint and lint_cmd:
                    log.info("Skipping lint (disabled via config)", repo=repo_name)
                ctx.lint_passed = True

            if test_cmd and not settings.skip_tests:
                log.info("Running tests", repo=repo_name, command=test_cmd)
                result = await session.run_command(f"cd {subdir} && {test_cmd}")
                ctx.tests_passed = result.exit_code == 0
                if not ctx.tests_passed:
                    log.warning("Tests failed", repo=repo_name, stderr=result.stderr[:500])
                    if ctx.validation_attempts < settings.max_validation_attempts:
                        ctx.validation_attempts += 1
                        raw_error = f"Tests failed in {repo_name}:\n{result.stdout}\n{result.stderr}"
                        category = categorize_error(raw_error)
                        ctx.error = retry_prompt_for_category(category, raw_error)
                        return ctx
            else:
                if settings.skip_tests and test_cmd:
                    log.info("Skipping tests (disabled via config)", repo=repo_name)
                ctx.tests_passed = True

        log.info(
            "Validation passed",
            lint_passed=ctx.lint_passed,
            tests_passed=ctx.tests_passed,
            attempts=ctx.validation_attempts,
        )

        return ctx


def _check_new_dependencies(files: list[dict], log) -> list[str]:
    """Check for dependency manifest files being modified and log warnings."""
    warnings = []
    for f in files:
        filename = f["path"].rsplit("/", 1)[-1]
        if filename in _DEPENDENCY_FILES and f.get("status") != "deleted":
            msg = f"Dependency file modified: {f['path']}"
            warnings.append(msg)
            log.warning("New dependencies detected", file=f["path"])
    return warnings

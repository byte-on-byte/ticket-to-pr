"""Error categorization for smarter validation retries.

Maps raw error output to categories and generates focused retry prompts
so the agent gets targeted instructions instead of a generic "fix the error".
"""

from __future__ import annotations

import re
from enum import Enum


class ErrorCategory(str, Enum):
    LINT = "lint"
    TEST_FAILURE = "test_failure"
    TYPE_ERROR = "type_error"
    BUILD_ERROR = "build_error"
    TIMEOUT = "timeout"
    DEPENDENCY = "dependency"
    UNKNOWN = "unknown"


# Ordered — first match wins. More specific patterns come first.
_PATTERNS: list[tuple[re.Pattern, ErrorCategory]] = [
    # Lint errors (very specific tool names — match first)
    (re.compile(r"eslint|ruff|pylint|flake8|stylelint|biome.*lint", re.I), ErrorCategory.LINT),
    (re.compile(r"linting failed|lint error", re.I), ErrorCategory.LINT),

    # Type errors (specific type-checker output)
    (re.compile(r"TS\d{4}:|type error|TypeError|mypy|pyright|tsc.*error", re.I), ErrorCategory.TYPE_ERROR),

    # Dependency issues (before build — "Module not found" is a dep issue)
    (re.compile(r"cannot find module|ModuleNotFoundError|ImportError|No matching version|Module not found", re.I), ErrorCategory.DEPENDENCY),
    (re.compile(r"npm ERR!|pip.*error.*no matching distribution", re.I), ErrorCategory.DEPENDENCY),

    # Build errors (before test failures — "build failed" should not match test)
    (re.compile(r"build failed|compilation error|SyntaxError", re.I), ErrorCategory.BUILD_ERROR),
    (re.compile(r"esbuild|webpack|vite.*error|rollup.*error", re.I), ErrorCategory.BUILD_ERROR),

    # Test failures (specific test runner output)
    (re.compile(r"FAIL|FAILED|test.*failed|AssertionError|assert.*error|pytest|vitest|jest", re.I), ErrorCategory.TEST_FAILURE),
    (re.compile(r"\d+ (failing|failed)", re.I), ErrorCategory.TEST_FAILURE),

    # Timeout
    (re.compile(r"timeout|timed out|SIGTERM|killed", re.I), ErrorCategory.TIMEOUT),
]


def categorize_error(error_output: str) -> ErrorCategory:
    """Classify error output into a category."""
    for pattern, category in _PATTERNS:
        if pattern.search(error_output):
            return category
    return ErrorCategory.UNKNOWN


_RETRY_TEMPLATES: dict[ErrorCategory, str] = {
    ErrorCategory.LINT: (
        "The linter found issues. Fix ALL lint errors below, then re-run the lint command to verify:\n\n{error}"
    ),
    ErrorCategory.TEST_FAILURE: (
        "Tests are failing. Read the test output carefully, fix the failing tests or the code they test, "
        "then re-run the test command to verify:\n\n{error}"
    ),
    ErrorCategory.TYPE_ERROR: (
        "There are type errors. Fix ALL type errors below, then re-run the type checker to verify:\n\n{error}"
    ),
    ErrorCategory.BUILD_ERROR: (
        "The build is failing. Fix the build errors below, then re-run the build command to verify:\n\n{error}"
    ),
    ErrorCategory.DEPENDENCY: (
        "There are missing or incompatible dependencies. Install the required packages or fix the imports, "
        "then verify the fix:\n\n{error}"
    ),
    ErrorCategory.TIMEOUT: (
        "The previous command timed out. Check for infinite loops, hanging processes, or commands that need "
        "a timeout flag. Fix the issue and retry:\n\n{error}"
    ),
    ErrorCategory.UNKNOWN: (
        "The previous step failed with the following error. Investigate and fix the issue:\n\n{error}"
    ),
}


def retry_prompt_for_category(category: ErrorCategory, error: str) -> str:
    """Generate a focused retry prompt for the given error category."""
    template = _RETRY_TEMPLATES[category]
    # Truncate very long error output to keep prompts reasonable
    if len(error) > 4000:
        error = error[:3800] + "\n\n... (truncated)"
    return template.format(error=error)

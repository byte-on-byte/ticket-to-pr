
from src.mcp.error_categories import ErrorCategory, categorize_error, retry_prompt_for_category


# ── categorize_error ─────────────────────────────────────────────────

def test_categorize_lint_eslint():
    assert categorize_error("ESLint found 3 errors") == ErrorCategory.LINT


def test_categorize_lint_ruff():
    assert categorize_error("ruff check failed with 2 issues") == ErrorCategory.LINT


def test_categorize_test_failure_pytest():
    assert categorize_error("FAILED tests/test_foo.py::test_bar") == ErrorCategory.TEST_FAILURE


def test_categorize_test_failure_jest():
    assert categorize_error("Test Suites: 1 failed, 2 passed") == ErrorCategory.TEST_FAILURE


def test_categorize_test_failure_count():
    assert categorize_error("3 failing tests") == ErrorCategory.TEST_FAILURE


def test_categorize_type_error_typescript():
    assert categorize_error("TS2322: Type 'string' is not assignable") == ErrorCategory.TYPE_ERROR


def test_categorize_type_error_mypy():
    assert categorize_error("mypy found errors") == ErrorCategory.TYPE_ERROR


def test_categorize_build_error():
    assert categorize_error("Build failed: SyntaxError in app.ts") == ErrorCategory.BUILD_ERROR


def test_categorize_build_error_module():
    assert categorize_error("Module not found: ./components/Button") == ErrorCategory.DEPENDENCY


def test_categorize_dependency_npm():
    assert categorize_error("npm ERR! 404 Not Found") == ErrorCategory.DEPENDENCY


def test_categorize_dependency_import():
    assert categorize_error("ModuleNotFoundError: No module named 'foo'") == ErrorCategory.DEPENDENCY


def test_categorize_timeout():
    assert categorize_error("Process timed out after 300s") == ErrorCategory.TIMEOUT


def test_categorize_unknown():
    assert categorize_error("something completely different happened") == ErrorCategory.UNKNOWN


# ── retry_prompt_for_category ────────────────────────────────────────

def test_retry_prompt_lint():
    prompt = retry_prompt_for_category(ErrorCategory.LINT, "ESLint: 2 errors")
    assert "lint" in prompt.lower()
    assert "ESLint: 2 errors" in prompt


def test_retry_prompt_test():
    prompt = retry_prompt_for_category(ErrorCategory.TEST_FAILURE, "FAILED test_foo")
    assert "test" in prompt.lower()
    assert "FAILED test_foo" in prompt


def test_retry_prompt_truncates_long_error():
    long_error = "x" * 5000
    prompt = retry_prompt_for_category(ErrorCategory.UNKNOWN, long_error)
    assert "truncated" in prompt
    assert len(prompt) < 5000


def test_all_categories_have_templates():
    """Every ErrorCategory should have a retry template."""
    for cat in ErrorCategory:
        prompt = retry_prompt_for_category(cat, "test error")
        assert len(prompt) > 0
        assert "test error" in prompt

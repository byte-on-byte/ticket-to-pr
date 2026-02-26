from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    # Redis
    redis_host: str = "localhost"
    redis_port: int = 6379
    redis_password: str = ""

    # PostgreSQL
    database_url: str = "postgresql+asyncpg://ticketpr:ticketpr@localhost:5432/ticketpr"

    # OpenAI (for triage + repo resolver)
    openai_api_key: str = ""
    openai_model: str = "gpt-4.1-mini"

    # E2B (optional)
    e2b_api_key: str = ""

    # Sandbox
    sandbox_provider: str = "local"  # "local" or "e2b"

    # Coding agent backend
    coding_agent: str = "codex"  # "codex", "claude", or "opencode"
    codex_api_key: str = ""  # OpenAI key for Codex; leave empty to use OAuth
    codex_model: str = ""
    opencode_model: str = ""

    # Encryption (same ENCRYPTION_KEY as ingestion, for reading credentials)
    encryption_key: str = ""

    # Feature flags
    enable_follow_ups: bool = True

    # Pipeline
    coding_timeout_seconds: int = 300
    max_validation_attempts: int = 3
    skip_lint: bool = False
    skip_tests: bool = False

    # GitHub App (for repo sync/profiling)
    github_app_id: str = ""
    github_app_private_key_path: str = ""

    model_config = {"env_file": ".env", "env_file_encoding": "utf-8", "extra": "ignore"}


settings = Settings()

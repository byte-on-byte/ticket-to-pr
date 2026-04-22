from urllib.parse import urlparse

from pydantic import model_validator
from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    # Redis — prefer TTPR_REDIS_URI, falls back to individual fields
    ttpr_redis_uri: str = ""
    redis_host: str = "localhost"
    redis_port: int = 6379
    redis_password: str = ""

    @model_validator(mode="after")
    def _parse_redis_uri(self) -> "Settings":
        """If ttpr_redis_uri is set, parse it into redis_host/port/password."""
        if self.ttpr_redis_uri:
            parsed = urlparse(self.ttpr_redis_uri)
            if parsed.hostname:
                self.redis_host = parsed.hostname
            if parsed.port:
                self.redis_port = parsed.port
            if parsed.password:
                self.redis_password = parsed.password
        return self

    # PostgreSQL
    database_url: str = "postgresql+asyncpg://ticketpr:ticketpr@localhost:5432/ticketpr"

    # OpenAI (for triage + repo resolver)
    openai_api_key: str = ""
    openai_model: str = "gpt-4.1-mini"

    # E2B (optional)
    e2b_api_key: str = ""

    # Environment backend (default when no per-tenant config exists)
    default_environment_backend: str = "local"  # "local", "docker", "ssh", "e2b"

    # Coding agent backend (fallback when no per-tenant config exists)
    coding_agent: str = "codex"  # "codex", "claude", or "opencode"
    codex_api_key: str = ""  # OpenAI key for Codex; leave empty to use OAuth
    codex_model: str = ""
    opencode_model: str = ""

    # Encryption (same ENCRYPTION_KEY as ingestion, for reading credentials)
    encryption_key: str = ""

    # Feature flags
    enable_follow_ups: bool = True
    enable_phase1_runtime_v2: bool = False
    enable_event_journal_v1: bool = False
    enable_run_explorer_v2: bool = False
    enable_codex_only_onboarding_v1: bool = False
    codex_home_template: str = ""  # Template copied into isolated per-run Codex homes
    codex_bundle_home: str = ""    # Shared managed bundle catalog for skills and MCP descriptors

    # Pipeline
    agent_timeout_seconds: int = 1800  # 30 min default for agent execution
    max_validation_attempts: int = 3
    skip_lint: bool = False
    skip_tests: bool = False

    # Agent execution controls
    agent_max_turns: int = 30           # Max agentic turns per run (Claude Code)
    agent_budget_usd: float = 5.0      # Max spend per run (Claude Code)
    agent_model: str = "sonnet"         # Default model for coding agents

    # Agent session management
    awaiting_input_timeout_hours: int = 24
    max_resume_count: int = 5

    # Phase 4: investigation + memory
    enable_investigation: bool = True
    enable_agent_memory: bool = True
    investigation_timeout_fraction: float = 0.25
    investigation_max_timeout: int = 300
    memory_limit_per_repo: int = 50
    memory_retrieval_limit: int = 5

    # Docker environment defaults
    docker_base_image: str = "ghcr.io/ticket-to-pr/agent-base:latest"
    docker_memory_mb: int = 4096

    # GitHub App (for repo sync/profiling)
    github_app_id: str = ""
    github_app_private_key_path: str = ""

    model_config = {"env_file": ".env", "env_file_encoding": "utf-8", "extra": "ignore"}


settings = Settings()

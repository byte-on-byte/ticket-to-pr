from datetime import datetime
from uuid import uuid4

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    Index,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSON, JSONB, UUID
from sqlalchemy.orm import DeclarativeBase, relationship


class Base(DeclarativeBase):
    pass


class Ticket(Base):
    __tablename__ = "tickets"
    __table_args__ = (
        UniqueConstraint("tenant_id", "source", "external_id", name="tickets_tenant_source_external_idx"),
        Index("tickets_status_idx", "status"),
        Index("tickets_tenant_idx", "tenant_id"),
        Index("tickets_thread_idx", "tenant_id", "source", "thread_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), nullable=False)
    source = Column(String(50), nullable=False)
    external_id = Column(String(255), nullable=False)
    title = Column(Text, nullable=False)
    description = Column(Text, nullable=False)
    tags = Column(ARRAY(Text), nullable=False, default=list)
    thread_id = Column(String(500), nullable=True)
    reply_metadata = Column(JSON, nullable=True)
    classification = Column(String(50), nullable=True)
    classification_confidence = Column(Float, nullable=True)
    status = Column(String(50), nullable=False, default="pending")
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)

    agent_runs = relationship("AgentRun", back_populates="ticket")


class AgentRun(Base):
    __tablename__ = "agent_runs"
    __table_args__ = (
        Index("agent_runs_ticket_idx", "ticket_id"),
        Index("agent_runs_status_idx", "status"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), nullable=False)
    ticket_id = Column(UUID(as_uuid=True), ForeignKey("tickets.id"), nullable=False)
    target_repo = Column(String(255), nullable=True)
    status = Column(String(50), nullable=False, default="pending")
    stages_completed = Column(ARRAY(Text), nullable=False, default=list)
    failed_stage = Column(String(100), nullable=True)
    error_message = Column(Text, nullable=True)
    diff = Column(Text, nullable=True)
    files_changed = Column(ARRAY(Text), nullable=False, default=list)
    branch_name = Column(String(255), nullable=True)
    pr_url = Column(String(500), nullable=True)
    pr_number = Column(Integer, nullable=True)
    runtime_spec_id = Column(UUID(as_uuid=True), ForeignKey("runtime_specs.id"), nullable=True)
    session_id = Column(UUID(as_uuid=True), ForeignKey("agent_sessions.id"), nullable=True)
    token_usage = Column(JSON, nullable=True)
    cost_usd = Column(Float, nullable=True)
    started_at = Column(DateTime(timezone=True), nullable=True)
    completed_at = Column(DateTime(timezone=True), nullable=True)
    duration_seconds = Column(Float, nullable=True)

    ticket = relationship("Ticket", back_populates="agent_runs")


class Tenant(Base):
    __tablename__ = "tenants"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), nullable=False, unique=True)
    github_installation_id = Column(BigInteger, nullable=True)
    github_org = Column(String(255), nullable=True)
    active_coding_agent = Column(String(50), nullable=True)
    status = Column(String(50), nullable=False, default="active")
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)

    repo_profiles = relationship("RepoProfile", back_populates="tenant")
    source_connections = relationship("SourceConnection", back_populates="tenant")


class RepoProfile(Base):
    __tablename__ = "repo_profiles"
    __table_args__ = (
        UniqueConstraint("tenant_id", "repo_full_name", name="repo_profiles_tenant_repo_idx"),
        Index("repo_profiles_tenant_active_idx", "tenant_id", "is_active"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    repo_full_name = Column(String(500), nullable=False)
    default_branch = Column(String(255), nullable=False, default="main")
    profile = Column(JSONB, nullable=False, default=dict)
    description = Column(Text, nullable=False, default="")
    is_active = Column(Boolean, nullable=False, default=True)
    is_selected = Column(Boolean, nullable=False, default=True)
    last_synced_at = Column(DateTime(timezone=True), nullable=True)
    last_profiled_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)

    tenant = relationship("Tenant", back_populates="repo_profiles")


class IntegrationConfig(Base):
    __tablename__ = "integration_configs"
    __table_args__ = (
        UniqueConstraint("integration_id", "tenant_id", name="integration_configs_integration_tenant_idx"),
        Index("integration_configs_tenant_idx", "tenant_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    integration_id = Column(String(50), nullable=False)
    tenant_id = Column(String(255), nullable=False)
    encrypted_credentials = Column(Text, nullable=False)
    configured_at = Column(DateTime(timezone=True), nullable=True)
    last_health_check = Column(JSONB, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)


class SetupSession(Base):
    __tablename__ = "setup_sessions"
    __table_args__ = (
        Index("setup_sessions_state_idx", "state"),
        Index("setup_sessions_integration_tenant_idx", "integration_id", "tenant_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    integration_id = Column(String(50), nullable=False)
    tenant_id = Column(String(255), nullable=False)
    state = Column(String(255), nullable=False, unique=True)
    redirect_uri = Column(Text, nullable=True)
    session_metadata = Column("metadata", JSONB, nullable=True, default=dict)
    expires_at = Column(DateTime(timezone=True), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)


class SourceConnection(Base):
    __tablename__ = "source_connections"
    __table_args__ = (
        UniqueConstraint("source_type", "source_identifier", name="source_connections_type_identifier_idx"),
        Index("source_connections_tenant_idx", "tenant_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    source_type = Column(String(50), nullable=False)
    source_identifier = Column(String(255), nullable=False)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    connection_metadata = Column("metadata", JSONB, nullable=True, default=dict)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)

    tenant = relationship("Tenant", back_populates="source_connections")


class EnvironmentConfig(Base):
    __tablename__ = "environment_configs"
    __table_args__ = (
        Index("environment_configs_tenant_idx", "tenant_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    backend = Column(String(50), nullable=False)  # local, docker, ssh, e2b
    name = Column(String(255), nullable=False)
    config = Column(JSONB, nullable=False, default=dict)
    encrypted_secrets = Column(Text, nullable=True)
    capabilities = Column(ARRAY(Text), nullable=False, default=list)
    is_default = Column(Boolean, nullable=False, default=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)


class AgentSession(Base):
    __tablename__ = "agent_sessions"
    __table_args__ = (
        Index("agent_sessions_ticket_idx", "ticket_id"),
        Index("agent_sessions_tenant_idx", "tenant_id"),
        Index("agent_sessions_status_idx", "status"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    ticket_id = Column(String(255), nullable=False)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    environment_config_id = Column(UUID(as_uuid=True), ForeignKey("environment_configs.id"), nullable=True)
    environment_id = Column(String(255), nullable=True)  # backend-specific ID
    status = Column(String(50), nullable=False, default="provisioning")
    agent_backend = Column(String(50), nullable=True)  # codex, claude_code, opencode
    prompt = Column(Text, nullable=True)
    pending_question = Column(Text, nullable=True)
    resume_count = Column(Integer, nullable=False, default=0)
    started_at = Column(DateTime(timezone=True), nullable=True)
    completed_at = Column(DateTime(timezone=True), nullable=True)
    heartbeat_at = Column(DateTime(timezone=True), nullable=True)
    timeout_seconds = Column(Integer, nullable=False, default=1800)
    progress_key = Column(String(255), nullable=True)  # Redis pub/sub channel
    result = Column(JSONB, nullable=True)
    error = Column(Text, nullable=True)
    # Observability columns
    token_usage = Column(JSONB, nullable=True)            # {input: N, output: N}
    turns_completed = Column(Integer, nullable=True)      # agentic turns used
    cost_usd = Column(Float, nullable=True)               # LLM spend
    llm_model = Column(String(100), nullable=True)        # model used
    claude_session_id = Column(String(255), nullable=True) # for native resume
    codex_thread_id = Column(String(255), nullable=True)
    mcp_servers_loaded = Column(ARRAY(Text), nullable=True) # which MCP servers activated
    last_event_sequence = Column(Integer, nullable=False, default=0)
    retry_count = Column(Integer, nullable=False, default=0)
    retry_errors = Column(JSONB, nullable=True)            # error history
    # Phase 4: investigation support
    investigation_result = Column(JSONB, nullable=True)
    investigation_duration_seconds = Column(Float, nullable=True)
    agent_phase = Column(String(50), nullable=True)        # "investigation" | "coding"
    pipeline_summary = Column(JSONB, nullable=True)        # condensed stage timeline for historical visibility
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)


class TenantEnvironmentProfile(Base):
    __tablename__ = "tenant_environment_profiles"
    __table_args__ = (
        UniqueConstraint("tenant_id", "profile_key", name="tenant_env_profiles_tenant_key_idx"),
        Index("tenant_env_profiles_tenant_idx", "tenant_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    profile_key = Column(String(100), nullable=False)  # services|databases|cicd|deployment|debugging
    content = Column(JSONB, nullable=False, default=dict)
    description = Column(Text, nullable=True)
    is_active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)


class TenantRuntimeProfile(Base):
    __tablename__ = "tenant_runtime_profiles"
    __table_args__ = (
        UniqueConstraint("tenant_id", "profile_key", name="tenant_runtime_profiles_tenant_key_idx"),
        Index("tenant_runtime_profiles_tenant_idx", "tenant_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    profile_key = Column(String(100), nullable=False)
    description = Column(Text, nullable=True)
    is_default = Column(Boolean, nullable=False, default=False)
    content = Column(JSONB, nullable=False, default=dict)
    is_active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)


class TenantRuntimeBundle(Base):
    __tablename__ = "tenant_runtime_bundles"
    __table_args__ = (
        UniqueConstraint("runtime_family", "bundle_kind", "slug", name="tenant_runtime_bundles_runtime_kind_slug_idx"),
        Index("tenant_runtime_bundles_tenant_idx", "tenant_id", "is_active"),
        Index("tenant_runtime_bundles_shared_idx", "runtime_family", "bundle_kind", "is_shared"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=True)
    runtime_family = Column(String(50), nullable=False, default="codex")
    bundle_kind = Column(String(20), nullable=False)
    slug = Column(String(255), nullable=False)
    display_name = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)
    source_type = Column(String(50), nullable=False)
    source_ref = Column(Text, nullable=True)
    install_path = Column(Text, nullable=False)
    homepage_url = Column(Text, nullable=True)
    bundle_metadata = Column("metadata", JSONB, nullable=False, default=dict)
    is_shared = Column(Boolean, nullable=False, default=False)
    is_active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)


class RuntimeSpec(Base):
    __tablename__ = "runtime_specs"
    __table_args__ = (
        Index("runtime_specs_tenant_idx", "tenant_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    runtime_profile_id = Column(UUID(as_uuid=True), ForeignKey("tenant_runtime_profiles.id"), nullable=True)
    content = Column(JSONB, nullable=False)
    content_sha256 = Column(String(64), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)


class AgentMemory(Base):
    __tablename__ = "agent_memories"
    __table_args__ = (
        Index("agent_memories_tenant_repo_idx", "tenant_id", "repo_full_name"),
        Index("agent_memories_keywords_idx", "keywords", postgresql_using="gin"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    repo_full_name = Column(String(500), nullable=False)
    ticket_id = Column(String(255), nullable=False)
    session_id = Column(String(255), nullable=True)
    classification = Column(String(50), nullable=False)
    summary = Column(Text, nullable=False)
    keywords = Column(ARRAY(Text), nullable=False, default=list)
    resolution_type = Column(String(50), nullable=False)  # pr_created|resolved
    files_changed = Column(ARRAY(Text), nullable=False, default=list)
    pr_url = Column(String(500), nullable=True)
    quality_score = Column(Float, nullable=True)
    memory_metadata = Column("memory_metadata", JSONB, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)


class WorkflowEvent(Base):
    __tablename__ = "workflow_events"
    __table_args__ = (
        Index("workflow_events_tenant_idx", "tenant_id"),
        Index("workflow_events_run_sequence_idx", "run_id", "sequence", unique=True),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    run_id = Column(UUID(as_uuid=True), ForeignKey("agent_runs.id"), nullable=False)
    session_id = Column(UUID(as_uuid=True), ForeignKey("agent_sessions.id"), nullable=False)
    runtime_spec_id = Column(UUID(as_uuid=True), ForeignKey("runtime_specs.id"), nullable=True)
    sequence = Column(Integer, nullable=False)
    source = Column(String(50), nullable=False, default="codex")
    event_type = Column(String(100), nullable=False)
    event_family = Column(String(50), nullable=True)
    artifact_key = Column(String(255), nullable=True)
    payload = Column(JSONB, nullable=False, default=dict)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)


class WorkflowArtifact(Base):
    __tablename__ = "workflow_artifacts"
    __table_args__ = (
        Index("workflow_artifacts_tenant_idx", "tenant_id"),
        Index("workflow_artifacts_run_artifact_key_idx", "run_id", "artifact_key", unique=True),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    tenant_id = Column(String(255), ForeignKey("tenants.tenant_id"), nullable=False)
    run_id = Column(UUID(as_uuid=True), ForeignKey("agent_runs.id"), nullable=False)
    session_id = Column(UUID(as_uuid=True), ForeignKey("agent_sessions.id"), nullable=False)
    runtime_spec_id = Column(UUID(as_uuid=True), ForeignKey("runtime_specs.id"), nullable=True)
    artifact_key = Column(String(255), nullable=False)
    artifact_type = Column(String(100), nullable=False)
    storage_backend = Column(String(50), nullable=False, default="database")
    path = Column(String(1000), nullable=False)
    content_type = Column(String(100), nullable=True)
    size_bytes = Column(BigInteger, nullable=True)
    artifact_metadata = Column("metadata", JSONB, nullable=False, default=dict)
    created_at = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow)

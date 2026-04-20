from src.db.models import AgentRun, AgentSession, RuntimeSpec, TenantRuntimeProfile, WorkflowArtifact


def test_runtime_models_expose_phase1_runtime_fields():
    assert hasattr(AgentRun, "runtime_spec_id")
    assert hasattr(AgentRun, "session_id")
    assert hasattr(AgentSession, "codex_thread_id")
    assert hasattr(AgentSession, "last_event_sequence")
    assert hasattr(TenantRuntimeProfile, "content")
    assert hasattr(TenantRuntimeProfile, "description")
    assert hasattr(TenantRuntimeProfile, "is_default")
    assert hasattr(RuntimeSpec, "content")
    assert hasattr(RuntimeSpec, "content_sha256")
    assert hasattr(WorkflowArtifact, "path")

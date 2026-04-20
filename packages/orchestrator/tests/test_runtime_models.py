from src.db.models import AgentRun, AgentSession, RuntimeSpec, TenantRuntimeProfile, WorkflowArtifact
from src.db.models import WorkflowEvent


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
    assert RuntimeSpec.__table__.c.content.nullable is False
    assert RuntimeSpec.__table__.c.content.default is None
    assert RuntimeSpec.__table__.c.content_sha256.nullable is False
    assert "updated_at" not in RuntimeSpec.__table__.c
    assert WorkflowArtifact.__table__.c.path.nullable is False

    event_indexes = {
        index.name: (index.unique, [column.name for column in index.columns])
        for index in WorkflowEvent.__table__.indexes
    }
    artifact_indexes = {
        index.name: (index.unique, [column.name for column in index.columns])
        for index in WorkflowArtifact.__table__.indexes
    }

    assert event_indexes["workflow_events_run_sequence_idx"] == (True, ["run_id", "sequence"])
    assert artifact_indexes["workflow_artifacts_run_artifact_key_idx"] == (
        True,
        ["run_id", "artifact_key"],
    )

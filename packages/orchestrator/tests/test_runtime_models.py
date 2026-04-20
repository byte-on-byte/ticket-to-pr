from src.db.models import AgentRun, AgentSession


def test_runtime_models_expose_phase1_runtime_fields():
    assert hasattr(AgentRun, "runtime_spec_id")
    assert hasattr(AgentRun, "session_id")
    assert hasattr(AgentSession, "codex_thread_id")
    assert hasattr(AgentSession, "last_event_sequence")

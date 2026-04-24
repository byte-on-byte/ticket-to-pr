from src.workers.agent_worker import _build_repo_selection_resume_ticket


def test_repo_selection_resume_ticket_uses_user_answer_as_active_request():
    original_ticket = {
        "title": "hii",
        "description": "hii",
        "thread": [
            {
                "author": "user",
                "body": "hii",
                "timestamp": "2026-04-22T12:00:00Z",
            }
        ],
    }

    updated = _build_repo_selection_resume_ticket(
        original_ticket,
        "Which repo(s) should I inspect? (kc04/stock-market-backtesting)",
        "yes this repo only. and also i wanna know basic idea of the algo for backtesting that we are using",
    )

    assert updated["title"].startswith("yes this repo only")
    assert updated["description"].startswith("yes this repo only")
    assert len(updated["thread"]) == 3
    assert updated["thread"][-2]["author"] == "ticket-to-pr"
    assert "Which repo(s) should I inspect?" in updated["thread"][-2]["body"]
    assert updated["thread"][-1]["author"] == "user"
    assert updated["thread"][-1]["body"].startswith("yes this repo only")

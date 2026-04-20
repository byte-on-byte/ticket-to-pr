from src.observability.event_journal import assign_sequence_numbers


def test_assign_sequence_numbers_is_monotonic():
    seqs = assign_sequence_numbers(
        start=10,
        events=[{"name": "thread.started"}, {"name": "turn.started"}],
    )

    assert [item["sequence"] for item in seqs] == [11, 12]

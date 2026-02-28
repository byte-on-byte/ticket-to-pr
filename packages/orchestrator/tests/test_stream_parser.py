"""Tests for StreamJsonParser — both legacy and verbose formats."""

import json

from src.coding_agents.stream_parser import StreamJsonParser


# ── Verbose format (--verbose --output-format stream-json) ──────────

def test_verbose_system_init():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "system",
        "subtype": "init",
        "model": "claude-sonnet-4-6",
        "claude_code_version": "2.1.63",
        "session_id": "sess-123",
        "tools": ["Bash", "Read", "Write"],
    })
    chunks = parser.feed(line + "\n")
    assert len(chunks) == 1
    assert "Claude Code v2.1.63" in chunks[0].text
    assert "sonnet" in chunks[0].text
    assert "3 tools" in chunks[0].text
    assert parser.result_meta["session_id"] == "sess-123"


def test_verbose_assistant_text():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "assistant",
        "message": {
            "content": [{"type": "text", "text": "I'll fix the bug now."}],
        },
    })
    chunks = parser.feed(line + "\n")
    assert len(chunks) == 1
    assert "fix the bug" in chunks[0].text


def test_verbose_assistant_tool_use():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "assistant",
        "message": {
            "content": [
                {"type": "text", "text": "Let me read the file."},
                {"type": "tool_use", "name": "Read", "input": {"file_path": "/src/main.ts"}},
            ],
        },
    })
    chunks = parser.feed(line + "\n")
    assert len(chunks) == 2
    assert "read the file" in chunks[0].text
    assert "[Read]" in chunks[1].text
    assert "/src/main.ts" in chunks[1].text


def test_verbose_assistant_bash_command():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "assistant",
        "message": {
            "content": [
                {"type": "tool_use", "name": "Bash", "input": {"command": "npm test"}},
            ],
        },
    })
    chunks = parser.feed(line + "\n")
    assert len(chunks) == 1
    assert "[Bash]" in chunks[0].text
    assert "npm test" in chunks[0].text


def test_verbose_user_tool_result_string():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "user",
        "message": {
            "content": [
                {"type": "tool_result", "content": "File contents here..."},
            ],
        },
    })
    chunks = parser.feed(line + "\n")
    assert len(chunks) == 1
    assert "File contents" in chunks[0].text


def test_verbose_user_tool_result_list():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "user",
        "message": {
            "content": [
                {
                    "type": "tool_result",
                    "content": [{"type": "text", "text": "test output"}],
                },
            ],
        },
    })
    chunks = parser.feed(line + "\n")
    assert len(chunks) == 1
    assert "test output" in chunks[0].text


def test_verbose_result_event():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "result",
        "session_id": "sess-456",
        "num_turns": 5,
        "total_cost_usd": 0.15,
        "is_error": False,
        "duration_ms": 12000,
    })
    chunks = parser.feed(line + "\n")
    # No result text, so no chunks
    assert len(chunks) == 0
    assert parser.result_meta["session_id"] == "sess-456"
    assert parser.result_meta["num_turns"] == 5
    assert parser.result_meta["total_cost_usd"] == 0.15
    assert parser.result_meta["duration_ms"] == 12000


def test_verbose_full_conversation():
    """Test a realistic multi-event verbose stream."""
    parser = StreamJsonParser()
    events = [
        {"type": "system", "subtype": "init", "model": "claude-sonnet-4-6",
         "claude_code_version": "2.1.63", "session_id": "s1", "tools": ["Bash"]},
        {"type": "assistant", "message": {"content": [
            {"type": "text", "text": "I'll check the file."},
            {"type": "tool_use", "name": "Read", "input": {"file_path": "src/app.ts"}},
        ]}},
        {"type": "user", "message": {"content": [
            {"type": "tool_result", "content": "const x = 1;"},
        ]}},
        {"type": "assistant", "message": {"content": [
            {"type": "text", "text": "Found it. Fixing now."},
            {"type": "tool_use", "name": "Edit", "input": {"file_path": "src/app.ts"}},
        ]}},
        {"type": "result", "session_id": "s1", "num_turns": 2, "total_cost_usd": 0.05},
    ]

    all_chunks = []
    for event in events:
        all_chunks.extend(parser.feed(json.dumps(event) + "\n"))

    # Should have: init, text, tool_use, tool_result, text, tool_use = 6 chunks
    assert len(all_chunks) >= 5
    texts = [c.text for c in all_chunks]
    assert any("Claude Code" in t for t in texts)
    assert any("check the file" in t for t in texts)
    assert any("[Read]" in t for t in texts)
    assert any("const x" in t for t in texts)
    assert any("[Edit]" in t for t in texts)


# ── Legacy format (non-verbose stream-json) ──────────────────────────

def test_legacy_content_block_delta():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "content_block_delta",
        "delta": {"type": "text_delta", "text": "hello\n"},
    })
    chunks = parser.feed(line + "\n")
    assert len(chunks) == 1
    assert "hello" in chunks[0].text


def test_legacy_tool_use_start():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "content_block_start",
        "content_block": {"type": "tool_use", "name": "Bash"},
    })
    chunks = parser.feed(line + "\n")
    assert any("[Bash]" in c.text for c in chunks)


def test_legacy_result():
    parser = StreamJsonParser()
    line = json.dumps({
        "type": "result",
        "result": "Done. Fixed the issue.",
        "session_id": "s2",
        "num_turns": 3,
        "total_cost_usd": 0.10,
    })
    chunks = parser.feed(line + "\n")
    assert len(chunks) == 1
    assert "Fixed the issue" in chunks[0].text
    assert parser.result_meta["session_id"] == "s2"


def test_non_json_passthrough():
    parser = StreamJsonParser()
    chunks = parser.feed("Error: something went wrong\n")
    assert len(chunks) == 1
    assert "Error: something went wrong" in chunks[0].text


def test_truncates_long_tool_results():
    parser = StreamJsonParser()
    long_content = "x" * 500
    line = json.dumps({"type": "tool_result", "content": long_content})
    chunks = parser.feed(line + "\n")
    assert len(chunks) == 1
    assert "500 chars" in chunks[0].text
    assert len(chunks[0].text) < 400

"""Parser for Claude Code --output-format stream-json (NDJSON) output.

Each line is a JSON object representing a stream event. This parser
extracts human-readable text from the events for display in the UI,
while capturing metadata (session_id, cost, turns) from the final
result event.

Supports both output formats:
- Legacy (non-verbose): content_block_delta, content_block_start, etc.
- Verbose (--verbose): system, assistant, user, result events
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field

from src.environments.types import StreamChunk


@dataclass
class StreamJsonParser:
    """Parses Claude Code stream-json NDJSON into readable StreamChunks.

    Usage:
        parser = StreamJsonParser()
        for chunk in raw_chunks:
            for parsed in parser.feed(chunk.text):
                yield parsed
        # Flush remaining buffered text
        for parsed in parser.flush():
            yield parsed
        # Access captured metadata
        print(parser.result_meta)
    """

    _line_buffer: str = ""
    _text_buffer: str = ""
    _tool_input_buffer: str = ""
    _current_tool_name: str = ""
    _seen_outputs: list = field(default_factory=list)
    result_meta: dict = field(default_factory=dict)

    def feed(self, raw: str) -> list[StreamChunk]:
        """Feed raw text (may contain partial lines) and return parsed chunks."""
        self._line_buffer += raw
        chunks: list[StreamChunk] = []

        while "\n" in self._line_buffer:
            line, self._line_buffer = self._line_buffer.split("\n", 1)
            line = line.strip()
            if not line:
                continue

            parsed = self._parse_line(line)
            if parsed:
                chunks.extend(parsed)

        return chunks

    def flush(self) -> list[StreamChunk]:
        """Flush any remaining buffered content."""
        chunks: list[StreamChunk] = []

        # Process any remaining partial line
        remaining = self._line_buffer.strip()
        if remaining:
            parsed = self._parse_line(remaining)
            if parsed:
                chunks.extend(parsed)
            self._line_buffer = ""

        # Flush text buffer
        if self._text_buffer:
            chunks.append(StreamChunk(text=self._text_buffer, stream="stdout"))
            self._text_buffer = ""

        return chunks

    def _parse_line(self, line: str) -> list[StreamChunk] | None:
        """Parse a single JSON line into StreamChunks."""
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            # Not JSON — pass through as plain text
            return [StreamChunk(text=line + "\n", stream="stdout")]

        if not isinstance(event, dict):
            return [StreamChunk(text=line + "\n", stream="stdout")]

        event_type = event.get("type", "")

        # ── Verbose format events (--verbose --output-format stream-json) ──

        if event_type == "system":
            return self._parse_system(event)

        if event_type == "assistant":
            return self._parse_assistant(event)

        if event_type == "user":
            return self._parse_user(event)

        # ── Legacy format events (non-verbose stream-json) ──

        # --- Content text deltas ---
        if event_type == "content_block_delta":
            delta = event.get("delta", {})
            if delta.get("type") == "text_delta":
                text = delta.get("text", "")
                self._text_buffer += text
                # Flush on newlines for responsive display
                if "\n" in self._text_buffer:
                    result = [StreamChunk(text=self._text_buffer, stream="stdout")]
                    self._text_buffer = ""
                    return result
            elif delta.get("type") == "input_json_delta":
                # Tool input — accumulate to show what command/file is being used
                self._tool_input_buffer += delta.get("partial_json", "")
            return None

        # --- Content block boundaries ---
        if event_type == "content_block_start":
            # Flush any pending text
            chunks = self._flush_text()
            content_block = event.get("content_block", {})
            if content_block.get("type") == "tool_use":
                self._current_tool_name = content_block.get("name", "unknown")
                self._tool_input_buffer = ""
                label = self._tool_label(self._current_tool_name)
                chunks.append(StreamChunk(text=f"\n{label}\n", stream="stdout"))
            return chunks or None

        if event_type == "content_block_stop":
            chunks = self._flush_text()
            # Emit a concise summary of what tool input was provided
            if self._current_tool_name and self._tool_input_buffer:
                summary = self._extract_tool_command(
                    self._current_tool_name, self._tool_input_buffer
                )
                if summary:
                    chunks.append(StreamChunk(text=f"  $ {summary}\n", stream="stdout"))
            self._current_tool_name = ""
            self._tool_input_buffer = ""
            return chunks or None

        # --- Tool results ---
        if event_type == "tool_result":
            content = event.get("content", "")
            if isinstance(content, str) and content:
                # Dedup: skip if we've seen very similar output recently
                fingerprint = content[:200]
                if fingerprint in self._seen_outputs:
                    return [StreamChunk(
                        text="  (same output as before)\n", stream="stdout"
                    )]
                self._seen_outputs.append(fingerprint)
                if len(self._seen_outputs) > 30:
                    self._seen_outputs = self._seen_outputs[-20:]

                summary = self._summarize_tool_output(content)
                if summary:
                    return [StreamChunk(text=f"  {summary}\n", stream="stdout")]
            return None

        # ── Result event (both formats) ──
        if event_type == "result":
            result = event.get("result", "")
            self.result_meta = {
                "session_id": event.get("session_id", ""),
                "num_turns": event.get("num_turns", 0),
                "cost_usd": event.get("cost_usd", 0),
                "total_cost_usd": event.get("total_cost_usd", 0),
                "model": event.get("model", ""),
                "is_error": event.get("is_error", False),
                "duration_ms": event.get("duration_ms", 0),
            }
            # Emit the final result text if present
            if isinstance(result, str) and result.strip():
                return [StreamChunk(text=f"\n{result}\n", stream="stdout")]
            return None

        # --- System/message events we can label ---
        if event_type == "message_start":
            return None  # Metadata only, no display

        if event_type == "message_delta":
            return None

        if event_type == "message_stop":
            return self._flush_text() or None

        # Unknown event types — skip silently
        return None

    # ── Verbose format parsers ──

    def _parse_system(self, event: dict) -> list[StreamChunk] | None:
        """Parse verbose system events (init, etc.)."""
        subtype = event.get("subtype", "")
        if subtype == "init":
            model = event.get("model", "unknown")
            version = event.get("claude_code_version", "")
            tools = event.get("tools", [])
            session_id = event.get("session_id", "")
            self.result_meta["session_id"] = session_id
            info = f"Claude Code v{version} ({model})" if version else f"Claude Code ({model})"
            if tools:
                info += f" — {len(tools)} tools"
            return [StreamChunk(text=f"{info}\n", stream="stdout")]
        return None

    def _parse_assistant(self, event: dict) -> list[StreamChunk] | None:
        """Parse verbose assistant message events.

        Contains the full message with content blocks (text + tool_use).
        """
        message = event.get("message", {})
        content = message.get("content", [])
        if not isinstance(content, list):
            return None

        chunks: list[StreamChunk] = []
        for block in content:
            block_type = block.get("type", "")
            if block_type == "text":
                text = block.get("text", "")
                if text:
                    chunks.append(StreamChunk(text=text + "\n", stream="stdout"))
            elif block_type == "tool_use":
                tool_name = block.get("name", "unknown")
                label = self._tool_label(tool_name)
                tool_input = block.get("input", {})
                # Show command for Bash, file path for Read/Write/Edit
                detail = ""
                if tool_name == "Bash":
                    cmd = tool_input.get("command", "")
                    if cmd:
                        detail = f" {cmd[:120]}"
                elif tool_name in ("Read", "Write", "Edit", "Glob", "Grep"):
                    path = tool_input.get("file_path", tool_input.get("path", tool_input.get("pattern", "")))
                    if path:
                        detail = f" {path}"
                chunks.append(StreamChunk(text=f"\n{label}{detail}\n", stream="stdout"))

        return chunks or None

    def _parse_user(self, event: dict) -> list[StreamChunk] | None:
        """Parse verbose user message events (tool results)."""
        message = event.get("message", {})
        content = message.get("content", [])
        if not isinstance(content, list):
            return None

        chunks: list[StreamChunk] = []
        for block in content:
            block_type = block.get("type", "")
            if block_type == "tool_result":
                result_content = block.get("content", "")
                if isinstance(result_content, str) and result_content:
                    preview = result_content[:300]
                    if len(result_content) > 300:
                        preview += f"... ({len(result_content)} chars)"
                    chunks.append(StreamChunk(text=f"  {preview}\n", stream="stdout"))
                elif isinstance(result_content, list):
                    # Content can be a list of {type: text, text: ...} blocks
                    for sub in result_content:
                        if isinstance(sub, dict) and sub.get("type") == "text":
                            text = sub.get("text", "")
                            if text:
                                preview = text[:300]
                                if len(text) > 300:
                                    preview += f"... ({len(text)} chars)"
                                chunks.append(StreamChunk(text=f"  {preview}\n", stream="stdout"))

        return chunks or None

    def _flush_text(self) -> list[StreamChunk]:
        """Flush accumulated text buffer."""
        if self._text_buffer:
            chunk = StreamChunk(text=self._text_buffer, stream="stdout")
            self._text_buffer = ""
            return [chunk]
        return []

    @staticmethod
    def _tool_label(tool_name: str) -> str:
        """Generate a readable label for a tool use block."""
        labels = {
            "Bash": "[Bash]",
            "Read": "[Read]",
            "Write": "[Write]",
            "Edit": "[Edit]",
            "Glob": "[Glob]",
            "Grep": "[Grep]",
            "WebFetch": "[WebFetch]",
            "Task": "[Task]",
        }
        return labels.get(tool_name, f"[{tool_name}]")

    @staticmethod
    def _extract_tool_command(tool_name: str, raw_input: str) -> str:
        """Extract a concise command/file description from tool input JSON."""
        try:
            data = json.loads(raw_input)
        except json.JSONDecodeError:
            return ""

        if tool_name == "Bash":
            cmd = data.get("command", "")
            if len(cmd) > 150:
                return cmd[:150] + "..."
            return cmd

        if tool_name == "Read":
            return data.get("file_path", "")

        if tool_name in ("Write", "Edit"):
            return data.get("file_path", "")

        if tool_name == "Glob":
            return data.get("pattern", "")

        if tool_name == "Grep":
            pattern = data.get("pattern", "")
            path = data.get("path", "")
            return f'"{pattern}"' + (f" in {path}" if path else "")

        return ""

    @staticmethod
    def _summarize_tool_output(content: str) -> str:
        """Create a concise summary of tool output."""
        lines = content.split("\n")
        stripped = [line for line in lines if line.strip()]

        if not stripped:
            return ""

        # Diff output → show affected files and line stats
        diff_headers = [l for l in lines if l.startswith("diff --git")]
        if diff_headers:
            file_names = []
            for dh in diff_headers:
                parts = dh.split(" b/")
                if len(parts) >= 2:
                    file_names.append(parts[-1].strip())
            added = sum(
                1 for l in lines
                if l.startswith("+") and not l.startswith("+++")
            )
            removed = sum(
                1 for l in lines
                if l.startswith("-") and not l.startswith("---")
            )
            files_str = ", ".join(file_names[:5])
            if len(file_names) > 5:
                files_str += f" (+{len(file_names) - 5} more)"
            return f"{files_str} (+{added}/-{removed})"

        # Short content (<=3 non-empty lines) → show as-is
        if len(stripped) <= 3:
            preview = "\n  ".join(stripped)
            if len(preview) > 250:
                return preview[:250] + "..."
            return preview

        # Longer content → first 3 lines + count
        preview = "\n  ".join(stripped[:3])
        remaining = len(stripped) - 3
        return f"{preview}\n  ... ({remaining} more lines)"

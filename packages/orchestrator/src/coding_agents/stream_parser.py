"""Parser for Claude Code --output-format stream-json (NDJSON) output.

Each line is a JSON object representing a stream event. This parser
extracts human-readable text from the events for display in the UI,
while capturing metadata (session_id, cost, turns) from the final
result event.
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
            return None

        # --- Content block boundaries ---
        if event_type == "content_block_start":
            # Flush any pending text
            chunks = self._flush_text()
            content_block = event.get("content_block", {})
            if content_block.get("type") == "tool_use":
                tool_name = content_block.get("name", "unknown")
                label = self._tool_label(tool_name)
                chunks.append(StreamChunk(text=f"\n{label}\n", stream="stdout"))
            return chunks or None

        if event_type == "content_block_stop":
            return self._flush_text() or None

        # --- Tool results ---
        if event_type == "tool_result":
            content = event.get("content", "")
            if isinstance(content, str) and content:
                # Truncate long tool output
                preview = content[:300]
                if len(content) > 300:
                    preview += f"... ({len(content)} chars)"
                return [StreamChunk(text=f"  {preview}\n", stream="stdout")]
            return None

        # --- Result event (final) ---
        if event_type == "result":
            result = event.get("result", "")
            self.result_meta = {
                "session_id": event.get("session_id", ""),
                "num_turns": event.get("num_turns", 0),
                "cost_usd": event.get("cost_usd", 0),
                "total_cost_usd": event.get("total_cost_usd", 0),
                "model": event.get("model", ""),
                "is_error": event.get("is_error", False),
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

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class NormalizedEvent:
    name: str
    level: str
    payload: dict[str, Any]


def parse_codex_jsonl_line(line: str) -> NormalizedEvent:
    try:
        raw = json.loads(line)
    except json.JSONDecodeError:
        return NormalizedEvent(name="stderr.line", level="warn", payload={"text": line})

    if not isinstance(raw, dict):
        return NormalizedEvent(name="unknown", level="info", payload={"value": raw})

    return NormalizedEvent(
        name=str(raw.get("type", "unknown")),
        level="info",
        payload=raw,
    )

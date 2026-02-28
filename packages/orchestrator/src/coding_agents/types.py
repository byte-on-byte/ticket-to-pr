from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any


@dataclass
class CodingAgentResult:
    output: str  # agent's text output
    metadata: dict = field(default_factory=dict)  # parsed metadata (e.g. from stream-json)


class CodingAgent(ABC):
    @abstractmethod
    async def run(
        self,
        prompt: str,
        working_dir: str,
        on_chunk: Callable[..., Any] | None = None,
    ) -> CodingAgentResult: ...

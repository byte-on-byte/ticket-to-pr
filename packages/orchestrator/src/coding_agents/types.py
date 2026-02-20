from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass


@dataclass
class CodingAgentResult:
    output: str  # agent's text output


class CodingAgent(ABC):
    @abstractmethod
    async def run(self, prompt: str, working_dir: str) -> CodingAgentResult: ...

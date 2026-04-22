from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any


class TicketClassification(str, Enum):
    CONFIG_ISSUE = "config_issue"
    BUG = "bug"
    FEATURE = "feature"
    UNKNOWN = "unknown"


@dataclass
class PipelineContext:
    # Input fields (from ticket)
    ticket_id: str = ""
    tenant_id: str = ""
    source: str = ""
    external_id: str = ""
    title: str = ""
    description: str = ""
    thread: list[dict[str, Any]] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    reply_metadata: dict[str, Any] = field(default_factory=dict)

    # Triage output
    classification: TicketClassification = TicketClassification.UNKNOWN
    classification_confidence: float = 0.0
    classification_reasoning: str = ""
    config_resolution: str | None = None

    # Repo resolver input (user guidance from previous needs_input)
    repo_selection_hint: str = ""

    # Repo resolver output
    target_repos: list[str] = field(default_factory=list)
    repo_resolution_methods: dict[str, str] = field(default_factory=dict)  # repo -> "rule" | "llm" | "default"

    # Context assembly output
    assembled_context: str = ""
    relevant_files: list[str] = field(default_factory=list)

    # Coding output
    diffs: dict[str, str] = field(default_factory=dict)  # repo -> diff
    files_changed: dict[str, list[dict[str, str]]] = field(default_factory=dict)  # repo -> file list
    agent_log: str = ""
    branch_name: str = ""

    # Validation output
    lint_passed: bool | None = None
    tests_passed: bool | None = None
    validation_attempts: int = 0

    # Pipeline-level needs_input (e.g. repo resolver low confidence)
    needs_input: bool = False
    pending_question: str = ""

    # Error tracking
    error: str | None = None
    failed_stage: str | None = None

    # Timing
    started_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    stages_completed: list[str] = field(default_factory=list)

    # Follow-up fields
    is_follow_up: bool = False
    previous_branch_name: str | None = None
    previous_pr_number: int | None = None
    previous_pr_url: str | None = None
    previous_target_repo: str | None = None

    # Sandbox session (legacy, not serialized)
    sandbox_session: Any = None

    # Dev environment (not serialized)
    dev_environment: Any = None
    environment_info: Any = None
    environment_config: Any = None
    session_id: str | None = None
    run_id: str | None = None

    # Agent execution (built by AgentLaunchStage, consumed by agent worker)
    agent_prompt: str = ""
    agent_credentials: dict[str, Any] = field(default_factory=dict)
    agent_backend: str = ""
    agent_repo_profiles: dict[str, dict] = field(default_factory=dict)  # repo_name -> profile dict
    timeout_seconds: int = 1800

    # Phase 4: environment profiles + agent memory
    tenant_environment_profiles: dict[str, dict] = field(default_factory=dict)
    relevant_memories: list[dict] = field(default_factory=list)

    # Loaded repo registry (not serialized, reused across stages)
    repo_registry: Any = None

    @classmethod
    def from_ticket(
        cls,
        ticket_data: dict[str, Any],
        follow_up_context: dict[str, Any] | None = None,
    ) -> PipelineContext:
        ctx = cls(
            ticket_id=ticket_data.get("id", ""),
            tenant_id=ticket_data.get("tenantId", ""),
            source=ticket_data.get("source", ""),
            external_id=ticket_data.get("externalId", ""),
            title=ticket_data.get("title", ""),
            description=ticket_data.get("description", ""),
            thread=ticket_data.get("thread", []),
            tags=ticket_data.get("tags", []),
            reply_metadata=ticket_data.get("replyMetadata", {}),
        )

        if follow_up_context:
            ctx.is_follow_up = True
            ctx.previous_branch_name = follow_up_context.get("branchName")
            ctx.previous_pr_number = follow_up_context.get("prNumber")
            ctx.previous_pr_url = follow_up_context.get("prUrl")
            ctx.previous_target_repo = follow_up_context.get("targetRepo")

        return ctx

    @property
    def has_files_changed(self) -> bool:
        return any(files for files in self.files_changed.values())

    def to_result(self) -> dict[str, Any]:
        now = datetime.now(timezone.utc)
        duration = (now - self.started_at).total_seconds()

        if self.has_files_changed:
            status = "pr_updated" if self.is_follow_up else "pr_created"
        elif self.config_resolution:
            status = (
                "resolved"
                if self.classification == TicketClassification.CONFIG_ISSUE
                else "answered"
            )
        elif self.error:
            status = "failed"
        else:
            status = "needs_human"

        pr_title = None
        if self.has_files_changed:
            if self.is_follow_up:
                pr_title = f"follow-up: {self.title[:80]}"
            else:
                pr_title = f"fix: {self.title[:80]}"

        result: dict[str, Any] = {
            "ticketId": self.ticket_id,
            "tenantId": self.tenant_id,
            "status": status,
            "classification": self.classification.value,
            "classificationConfidence": self.classification_confidence,
            "configResolution": self.config_resolution,
            "diffs": self.diffs or None,
            "filesChanged": self.files_changed or None,
            "targetRepos": self.target_repos or None,
            "branchName": self.branch_name or None,
            "prTitle": pr_title,
            "prBody": self._build_pr_body() if self.has_files_changed else None,
            "failureReason": self.error,
            "replyMetadata": self.reply_metadata,
            "durationSeconds": duration,
            "completedAt": now.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        }

        if self.is_follow_up:
            result["isFollowUp"] = True
            result["previousPrUrl"] = self.previous_pr_url
            result["previousPrNumber"] = self.previous_pr_number

        return result

    def _build_pr_body(self) -> str:
        lines = [
            f"## Ticket: {self.title}",
            "",
            f"**Source:** {self.source} ({self.external_id})",
            f"**Classification:** {self.classification.value} (confidence: {self.classification_confidence:.0%})",
            "",
            "## Description",
            self.description[:500],
            "",
            "## Changes",
        ]

        for repo, files in self.files_changed.items():
            if not files:
                continue
            lines.append(f"\n### {repo}")
            for f in files:
                lines.append(f"- `{f['path']}` ({f.get('status', 'modified')})")

        lines.extend([
            "",
            "---",
            "*Generated by ticket-to-pr agent*",
        ])

        return "\n".join(lines)


class PipelineStage(ABC):
    @property
    @abstractmethod
    def name(self) -> str:
        ...

    @abstractmethod
    async def should_run(self, ctx: PipelineContext) -> bool:
        ...

    @abstractmethod
    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        ...

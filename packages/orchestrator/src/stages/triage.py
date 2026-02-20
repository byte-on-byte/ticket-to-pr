from __future__ import annotations

import json

import openai

from src.config import settings
from src.pipeline.types import PipelineContext, PipelineStage, TicketClassification
from src.shared.logger import logger

TRIAGE_PROMPT = """You are a support ticket classifier. Analyze the ticket and respond with a JSON object.

Ticket:
- Title: {title}
- Description: {description}
- Tags: {tags}
- Thread messages: {thread}

Classify the ticket into one of these categories:
1. "config_issue" - The user needs help with configuration, settings, or environment setup. These can be resolved with instructions, no code changes needed.
2. "bug" - A software bug that requires code changes to fix.
3. "feature" - A feature request that requires new code.
4. "unknown" - Cannot determine the category.

Respond with ONLY a JSON object (no markdown):
{{
  "classification": "<config_issue|bug|feature|unknown>",
  "confidence": <0.0-1.0>,
  "reasoning": "<brief explanation>",
  "config_resolution": "<if config_issue, provide the resolution instructions, otherwise null>"
}}"""


class TriageStage(PipelineStage):
    @property
    def name(self) -> str:
        return "triage"

    async def should_run(self, ctx: PipelineContext) -> bool:
        return True

    async def execute(self, ctx: PipelineContext) -> PipelineContext:
        log = logger.bind(stage="triage", ticket_id=ctx.ticket_id)

        client = openai.OpenAI(api_key=settings.openai_api_key)

        thread_text = "\n".join(
            f"[{m.get('author', 'unknown')}]: {m.get('body', '')}"
            for m in ctx.thread
        ) or "(no thread messages)"

        prompt = TRIAGE_PROMPT.format(
            title=ctx.title,
            description=ctx.description,
            tags=", ".join(ctx.tags) if ctx.tags else "(none)",
            thread=thread_text,
        )

        response = client.chat.completions.create(
            model=settings.openai_model,
            max_tokens=1024,
            messages=[{"role": "user", "content": prompt}],
        )

        response_text = response.choices[0].message.content.strip()
        log.debug("Triage response", raw_response=response_text)

        try:
            result = json.loads(response_text)
        except json.JSONDecodeError:
            # Try to extract JSON from the response
            start = response_text.find("{")
            end = response_text.rfind("}") + 1
            if start >= 0 and end > start:
                result = json.loads(response_text[start:end])
            else:
                log.warning("Failed to parse triage response as JSON")
                result = {
                    "classification": "unknown",
                    "confidence": 0.0,
                    "reasoning": "Failed to parse triage response",
                }

        classification_str = result.get("classification", "unknown")
        try:
            ctx.classification = TicketClassification(classification_str)
        except ValueError:
            ctx.classification = TicketClassification.UNKNOWN

        ctx.classification_confidence = float(result.get("confidence", 0.0))
        ctx.classification_reasoning = result.get("reasoning", "")

        if (
            ctx.classification == TicketClassification.CONFIG_ISSUE
            and ctx.classification_confidence >= 0.8
            and result.get("config_resolution")
        ):
            ctx.config_resolution = result["config_resolution"]
            log.info(
                "Config issue resolved without code changes",
                confidence=ctx.classification_confidence,
            )

        log.info(
            "Triage complete",
            classification=ctx.classification.value,
            confidence=ctx.classification_confidence,
        )

        return ctx

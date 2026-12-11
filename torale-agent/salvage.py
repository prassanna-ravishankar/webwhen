"""Salvage a watch run that reached its token budget.

The run's tool results are condensed into one request to a model with no tools,
which must decide from that evidence alone. A "met" verdict is accepted only
when every cited source was actually returned by a tool in the run; anything
else is recorded as inconclusive and not notified.
"""

import logging
import re
from collections.abc import Sequence
from typing import Literal

from pydantic_ai import Agent
from pydantic_ai.messages import ModelMessage, ModelRequest, ToolReturnPart
from pydantic_ai.usage import UsageLimits

from models import MonitoringResponse

logger = logging.getLogger(__name__)

SALVAGE_MARKER = "agent_salvage"
"""Log marker for every salvaged run, so they can be counted."""

SALVAGE_EVIDENCE_CHARS = 60_000
"""Cap on the condensed tool results sent to the salvage request."""

SALVAGE_USAGE_LIMITS = UsageLimits(request_limit=4, total_tokens_limit=120_000)

_URL = re.compile(r"https?://[^\s\"'<>)\]},]+")

Outcome = Literal["met", "not_met", "uncited"]


def _normalize(url: str) -> str:
    return url.rstrip(".,;:/").lower()


def _tool_returns(messages: Sequence[ModelMessage]) -> list[ToolReturnPart]:
    return [
        part
        for message in messages
        if isinstance(message, ModelRequest)
        for part in message.parts
        if isinstance(part, ToolReturnPart)
    ]


def gathered_urls(messages: Sequence[ModelMessage]) -> set[str]:
    """Every URL a tool returned during the run, normalized."""
    return {
        _normalize(url)
        for part in _tool_returns(messages)
        for url in _URL.findall(part.model_response_str())
    }


def evidence_digest(
    messages: Sequence[ModelMessage], max_chars: int = SALVAGE_EVIDENCE_CHARS
) -> str:
    """The run's tool results as text, oldest first, cut off at the cap."""
    blocks: list[str] = []
    used = 0
    for part in _tool_returns(messages):
        block = f"[{part.tool_name}]\n{part.model_response_str()}"
        room = max_chars - used
        if room <= 0:
            break
        blocks.append(block[:room])
        used += len(block[:room])
    return "\n\n".join(blocks)


def salvage_prompt(user_input: str, messages: Sequence[ModelMessage]) -> str:
    return (
        f"{user_input}\n\n<gathered-evidence>\n"
        f"{evidence_digest(messages)}\n</gathered-evidence>"
    )


def check_salvaged(
    response: MonitoringResponse, gathered: set[str]
) -> tuple[MonitoringResponse, Outcome]:
    """Accept a "met" verdict only when it cites results the run gathered."""
    if response.notification is None:
        return response, "not_met"
    cited = [_normalize(s) for s in response.sources]
    if cited and all(s in gathered for s in cited):
        return response, "met"
    return (
        MonitoringResponse(
            evidence=(
                "Inconclusive: the run reached its token budget and the salvaged "
                "answer did not cite evidence gathered in the run. "
                f"Salvaged reasoning: {response.evidence}"
            ),
            sources=[s for s in response.sources if _normalize(s) in gathered],
            confidence=0,
            next_run=None,
            notification=None,
            topic=response.topic,
        ),
        "uncited",
    )


async def salvage(
    agent: Agent[None, MonitoringResponse],
    user_input: str,
    messages: Sequence[ModelMessage],
    *,
    task_id: str,
) -> MonitoringResponse:
    """Run the no-tool salvage request and apply the citation check."""
    result = await agent.run(
        salvage_prompt(user_input, messages), usage_limits=SALVAGE_USAGE_LIMITS
    )
    response, outcome = check_salvaged(result.output, gathered_urls(messages))
    logger.warning(
        "%s outcome=%s task_id=%s tool_results=%d",
        SALVAGE_MARKER,
        outcome,
        task_id,
        len(_tool_returns(messages)),
        extra={"salvage_outcome": outcome, "monitoring_task_id": task_id},
    )
    return response

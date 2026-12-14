"""Keep a watch run inside its token budget.

Every model request resends the whole conversation, so each search result is paid
for again on every later request. Two measures keep that in check:

- trim_seen_results: once the model has read a search or fetch result, later
  requests carry only its title, URL and the first few hundred characters.
- search_budget_note: from SEARCH_NUDGE_AT searches on, the agent is told how
  many remain; the tools refuse searches past the budget (tools._spend_search).

Neither touches MonitoringDeps.evidence, which keeps every full result for the
budget salvage.
"""

from dataclasses import replace

from pydantic import BaseModel
from pydantic_ai import RunContext
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ToolReturnPart,
)

from models import (
    FetchResult,
    MonitoringDeps,
    ParallelSearchResult,
    ToolError,
    PerplexitySearchResult,
    TwitterSearchResult,
)
from runtime import SEARCH_NUDGE_AT, TRIMMED_RESULT_CHARS

TRIMMED_TOOLS = frozenset(
    {"perplexity_search", "parallel_search", "twitter_search", "fetch_url"}
)


def _cut(text: str | None) -> str | None:
    if text is None or len(text) <= TRIMMED_RESULT_CHARS:
        return text
    return text[:TRIMMED_RESULT_CHARS].rstrip() + "…"


def _trim_result(result: object) -> object:
    if isinstance(result, PerplexitySearchResult):
        return result.model_copy(update={"snippet": _cut(result.snippet)})
    if isinstance(result, ParallelSearchResult):
        text = _cut("\n".join(result.excerpts))
        return result.model_copy(update={"excerpts": [text] if text else []})
    if isinstance(result, TwitterSearchResult):
        return result.model_copy(update={"text": _cut(result.text)})
    if isinstance(result, FetchResult) and result.content:
        cut = _cut(result.content)
        if cut != result.content:
            return result.model_copy(update={"content": cut, "truncated": True})
    return result


def _trim(content: object) -> object:
    if isinstance(content, list):
        return [_trim_result(r) if isinstance(r, BaseModel) else r for r in content]
    return _trim_result(content)


def _acted(message: ModelMessage) -> bool:
    """A request carrying a tool result that ran: the model read what came before
    and acted on it. Retries (invalid arguments, a rejected answer), failed or
    denied calls, errors and budget refusals don't count."""
    return isinstance(message, ModelRequest) and any(
        isinstance(part, ToolReturnPart)
        and part.outcome == "success"
        and not _failed(part.content)
        for part in message.parts
    )


def _failed(content: object) -> bool:
    """An error or refusal brought nothing new; the model still needs what came before."""
    return isinstance(content, ToolError) or (
        isinstance(content, FetchResult) and content.error is not None
    )


def trim_seen_results(messages: list[ModelMessage]) -> list[ModelMessage]:
    """Shorten search and fetch results the model has already acted on.

    A result counts as read once a later tool call ran. Until then (the newest
    results, or ones followed only by an empty, cut-off or invalid response that
    is being retried) it goes in whole. Read results keep their title, URL and
    opening text, so the model can still refer to them, or fetch a page in full.
    """
    acted = max((i for i, m in enumerate(messages) if _acted(m)), default=-1)
    trimmed: list[ModelMessage] = []
    for i, message in enumerate(messages):
        if i < acted and isinstance(message, ModelRequest):
            parts = [
                replace(part, content=_trim(part.content))
                if isinstance(part, ToolReturnPart) and part.tool_name in TRIMMED_TOOLS
                else part
                for part in message.parts
            ]
            message = replace(message, parts=parts)
        trimmed.append(message)
    return trimmed


def search_budget_note(ctx: RunContext[MonitoringDeps]) -> str:
    """Tell the agent how many searches remain, once it is near the budget."""
    budget, used = ctx.deps.search_budget, ctx.deps.searches
    if budget is None or used < SEARCH_NUDGE_AT:
        return ""
    left = max(budget - used, 0)
    return (
        f"Searches used: {used} of {budget} ({left} left). Decide from what you have "
        "unless a specific gap remains; do not repeat a query that returned results, and use fetch_url to "
        "read a page you already found."
    )

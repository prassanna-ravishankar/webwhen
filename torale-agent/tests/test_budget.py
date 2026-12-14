"""A watch run searches within a budget, and pays for each result in full only once.

These run the production monitoring agent (its tools, instructions and history
processing) with a scripted model and fake search clients. All data is synthetic.
"""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from a2a.types import TaskArtifactUpdateEvent
from a2a.helpers import get_data_parts
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    ToolCallPart,
    ToolReturnPart,
)
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai.usage import UsageLimits

import server
from agent import create_monitoring_agent
from budget import _trim
from models import Clients, MonitoringDeps, ParallelSearchResult
from runtime import SEARCH_BUDGET, SEARCH_NUDGE_AT, TRIMMED_RESULT_CHARS
from server import ToraleAgentExecutor
from tests.test_salvage import salvage_agent
from tests.test_server import RecordingQueue, make_context
from tools import SEARCH_BUDGET_SPENT

LONG = "Version 2 ships on 1 March, after a long beta. " * 40  # ~1.9k chars


def url(n: int) -> str:
    return f"https://example.org/notes-{n}"


def clients() -> Clients:
    """Parallel returns one long, distinct result per call."""
    calls = 0

    async def search(**_):
        nonlocal calls
        calls += 1
        return SimpleNamespace(
            results=[
                SimpleNamespace(
                    title=f"Notes {calls}",
                    url=url(calls),
                    excerpts=[f"[{calls}] {LONG}"],
                )
            ]
        )

    parallel = MagicMock()
    parallel.beta.search = AsyncMock(side_effect=search)
    return Clients(
        parallel=parallel, perplexity=MagicMock(), mem0=MagicMock(), twitter=MagicMock()
    )


class Searcher:
    """A scripted model that runs parallel_search a set number of times, then answers."""

    def __init__(self, searches: int):
        self.searches = searches
        self.seen: list[list[ModelMessage]] = []

    def __call__(self, messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        self.seen.append(list(messages))
        turn = sum(isinstance(m, ModelResponse) for m in messages)
        if turn < self.searches:
            call = ToolCallPart(tool_name="parallel_search", args={"query": f"q{turn}"})
        else:
            call = ToolCallPart(
                tool_name=info.output_tools[0].name,
                args={"evidence": "done", "sources": [], "confidence": 50},
            )
        return ModelResponse(parts=[call])


def returns(messages: list[ModelMessage]) -> list[ToolReturnPart]:
    return [
        part
        for m in messages
        if isinstance(m, ModelRequest)
        for part in m.parts
        if isinstance(part, ToolReturnPart) and part.tool_name == "parallel_search"
    ]


def result(part: ToolReturnPart) -> ParallelSearchResult:
    """The single search result a parallel_search return carries."""
    assert isinstance(part.content, list) and len(part.content) == 1
    (only,) = part.content
    assert isinstance(only, ParallelSearchResult)
    return only


async def run(searches: int, budget: int | None = SEARCH_BUDGET):
    model = Searcher(searches)
    agent = create_monitoring_agent()
    deps = MonitoringDeps(clients=clients(), search_budget=budget)
    with agent.override(model=FunctionModel(model)):
        await agent.run("Tell me when version 2 ships.", deps=deps)
    return model, deps


@pytest.mark.asyncio
async def test_searches_past_the_budget_are_refused_without_calling_the_provider():
    model, deps = await run(SEARCH_BUDGET + 3)
    assert deps.clients.parallel.beta.search.await_count == SEARCH_BUDGET
    assert deps.searches == SEARCH_BUDGET
    last = returns(model.seen[-1])
    refused = [p for p in last if not isinstance(p.content, list)]
    assert len(refused) == 3
    assert all(SEARCH_BUDGET_SPENT in str(p.content) for p in refused)


@pytest.mark.asyncio
async def test_a_run_without_a_budget_is_not_limited():
    model, deps = await run(SEARCH_BUDGET + 2, budget=None)
    assert deps.clients.parallel.beta.search.await_count == SEARCH_BUDGET + 2


@pytest.mark.asyncio
async def test_the_agent_is_told_how_many_searches_remain_near_the_budget():
    model, _ = await run(SEARCH_BUDGET)
    notes = [
        next(m for m in reversed(seen) if isinstance(m, ModelRequest)).instructions
        or ""
        for seen in model.seen
    ]
    # Request k is sent after k searches.
    for searches, text in enumerate(notes):
        told = "Searches used:" in text
        assert told == (searches >= SEARCH_NUDGE_AT), (searches, text[-200:])
    assert f"Searches used: {SEARCH_BUDGET} of {SEARCH_BUDGET} (0 left)" in notes[-1]


@pytest.mark.asyncio
async def test_results_are_sent_whole_once_then_shortened():
    model, _ = await run(4)
    for seen in model.seen[1:]:
        parts = returns(seen)
        *older, newest = parts
        newest_text = result(newest).excerpts[0]
        assert newest_text.endswith(LONG)  # the unread result goes whole
        for n, part in enumerate(older, start=1):
            seen = result(part)
            assert seen.url == url(n) and seen.title == f"Notes {n}"
            assert seen.excerpts[0].startswith(f"[{n}] Version 2 ships")
            assert len(seen.excerpts[0]) <= TRIMMED_RESULT_CHARS + 1


@pytest.mark.asyncio
async def test_trimming_keeps_tool_calls_for_the_activity_log():
    model, _ = await run(3)
    calls = [
        p
        for m in model.seen[-1]
        if isinstance(m, ModelResponse)
        for p in m.parts
        if isinstance(p, ToolCallPart)
    ]
    assert [c.args for c in calls] == [{"query": f"q{i}"} for i in range(3)]


@pytest.mark.asyncio
async def test_salvage_after_trimming_sees_and_can_cite_every_full_result(monkeypatch):
    """The salvage reads deps.evidence, which trimming never touches."""
    monkeypatch.setattr(server, "MONITORING_USAGE_LIMITS", UsageLimits(request_limit=4))
    model = Searcher(searches=99)
    agent = create_monitoring_agent()
    prompts: list[str] = []
    answer = {
        "evidence": "The first notes give the date.",
        "sources": [url(1)],
        "confidence": 80,
        "next_run": "2026-03-02T00:00:00Z",
        "notification": "Version 2 ships on 1 March.",
    }
    executor = ToraleAgentExecutor(agent, salvage_agent=salvage_agent(answer, prompts))
    executor.clients = clients()
    queue = RecordingQueue()
    with agent.override(model=FunctionModel(model)):
        await executor.execute(make_context(), queue)

    # The model saw result 1 shortened by the last request...
    (first, *_) = returns(model.seen[-1])
    assert len(result(first).excerpts[0]) <= TRIMMED_RESULT_CHARS + 1
    # ...but the salvage got it, and every other result, in full, and may cite it.
    for n in range(1, 4):
        assert f"{url(n)}\n" in prompts[0] and f"[{n}] {LONG.strip()}" in prompts[0]
    artifact = next(e for e in queue.events if isinstance(e, TaskArtifactUpdateEvent))
    response = get_data_parts(artifact.artifact.parts)[0]
    assert response["notification"] == "Version 2 ships on 1 March."
    assert response["sources"] == [url(1)]


@pytest.fixture(autouse=True)
def no_shared_memory(monkeypatch):
    monkeypatch.delenv("SHARED_MEMORY_RECALL", raising=False)


def test_the_result_text_kept_is_bounded():
    cut = _trim([ParallelSearchResult(title="t", url=url(1), excerpts=[LONG, LONG])])
    assert isinstance(cut, list)
    (one,) = cut
    assert isinstance(one, ParallelSearchResult)
    assert len(one.excerpts) == 1 and len(one.excerpts[0]) <= TRIMMED_RESULT_CHARS + 1
    assert json.loads(one.model_dump_json())["url"] == url(1)

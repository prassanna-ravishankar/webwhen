"""A watch run searches within a budget, and pays for each result in full only once.

These run the production monitoring agent (its tools, instructions and history
processing) with a scripted model and fake search clients. All data is synthetic.
"""

import asyncio
import json
from typing import Any, Literal, cast
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import parallel
import perplexity
import pytest
from a2a.types import TaskArtifactUpdateEvent
from a2a.helpers import get_data_parts
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai import RunContext
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai.usage import UsageLimits

import server
from agent import create_monitoring_agent
from budget import _trim, trim_seen_results
from models import (
    Clients,
    FetchResult,
    MonitoringDeps,
    ParallelSearchResult,
    PerplexitySearchResult,
    ToolError,
    TwitterSearchResult,
    twitter_client,
)
from runtime import SEARCH_BUDGET, SEARCH_NUDGE_AT, TRIMMED_RESULT_CHARS
from server import ToraleAgentExecutor
from tests.test_salvage import salvage_agent
from tests.test_server import RecordingQueue, make_context
from tools import SEARCH_BUDGET_BUSY, SEARCH_BUDGET_SPENT, _SearchSlot

SEARCH_TOOLS = ("parallel_search", "perplexity_search", "twitter_search")
PROVIDER_REQUEST = httpx.Request("POST", "https://provider.example/search")

LONG = "Version 2 ships on 1 March, after a long beta. " * 40  # ~1.9k chars


def url(n: int) -> str:
    return f"https://example.org/notes-{n}"


Failure = Literal["api", "unreadable", "wrong_shape"] | None


def clients(fail: Failure = None) -> Clients:
    """Every search tool returns one long, distinct result per call, or fails:
    "api" with the provider's error, "unreadable" with a body the SDK can't read,
    "wrong_shape" with valid JSON of the wrong structure."""
    calls = 0

    def next_n() -> int:
        nonlocal calls
        calls += 1
        return calls

    async def parallel_search(**_):
        if fail == "api":
            raise parallel.APIError("down", request=PROVIDER_REQUEST, body=None)
        if fail == "unreadable":
            json.loads("<html>")
        if fail == "wrong_shape":
            return []
        n = next_n()
        return SimpleNamespace(
            results=[
                SimpleNamespace(
                    title=f"Notes {n}", url=url(n), excerpts=[f"[{n}] {LONG}"]
                )
            ]
        )

    async def perplexity_search(**_):
        if fail == "api":
            raise perplexity.APIError("down", request=PROVIDER_REQUEST, body=None)
        if fail == "unreadable":
            json.loads("<html>")
        if fail == "wrong_shape":
            return []
        n = next_n()
        return SimpleNamespace(
            results=[
                SimpleNamespace(
                    title=f"Notes {n}",
                    url=url(n),
                    snippet=f"[{n}] {LONG}",
                    date="2025-06-01",
                    last_updated=None,
                )
            ]
        )

    async def twitter_get(*_, **__):
        if fail == "api":
            raise httpx.ConnectError("down")
        if fail == "wrong_shape":
            return httpx.Response(
                200, json={"tweets": [{"author": None}]}, request=PROVIDER_REQUEST
            )
        if fail == "unreadable":
            return httpx.Response(
                200, json=["not", "an", "object"], request=PROVIDER_REQUEST
            )
        n = next_n()
        tweet = {"text": f"[{n}] {LONG}", "url": url(n), "author": {"userName": "a"}}
        return httpx.Response(200, json={"tweets": [tweet]}, request=PROVIDER_REQUEST)

    parallel_client = MagicMock()
    parallel_client.beta.search = AsyncMock(side_effect=parallel_search)
    perplexity_client = MagicMock()
    perplexity_client.search.create = AsyncMock(side_effect=perplexity_search)
    twitter = MagicMock()
    twitter.get = AsyncMock(side_effect=twitter_get)
    return Clients(
        parallel=parallel_client,
        perplexity=perplexity_client,
        mem0=MagicMock(),
        twitter=twitter,
    )


def provider(deps: MonitoringDeps, tool: str) -> AsyncMock:
    c = deps.clients
    assert c is not None and c.twitter is not None
    mocks: dict[str, Any] = {
        "parallel_search": c.parallel.beta.search,
        "perplexity_search": c.perplexity.search.create,
        "twitter_search": c.twitter.get,
    }
    return mocks[tool]


class Searcher:
    """A scripted model that runs one search tool a set number of times, then answers."""

    def __init__(self, searches: int, tool: str = "parallel_search"):
        self.searches = searches
        self.tool = tool
        self.seen: list[list[ModelMessage]] = []

    def __call__(self, messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        self.seen.append(list(messages))
        turn = sum(isinstance(m, ModelResponse) for m in messages)
        if turn < self.searches:
            call = ToolCallPart(tool_name=self.tool, args={"query": f"q{turn}"})
        else:
            call = ToolCallPart(
                tool_name=info.output_tools[0].name,
                args={"evidence": "done", "sources": [], "confidence": 50},
            )
        return ModelResponse(parts=[call])


def returns(
    messages: list[ModelMessage], tool: str = "parallel_search"
) -> list[ToolReturnPart]:
    return [
        part
        for m in messages
        if isinstance(m, ModelRequest)
        for part in m.parts
        if isinstance(part, ToolReturnPart) and part.tool_name == tool
    ]


def result(part: ToolReturnPart) -> ParallelSearchResult:
    """The single search result a parallel_search return carries."""
    assert isinstance(part.content, list) and len(part.content) == 1
    (only,) = part.content
    assert isinstance(only, ParallelSearchResult)
    return only


async def run(
    searches: int,
    budget: int | None = SEARCH_BUDGET,
    tool: str = "parallel_search",
    fail: Failure = None,
):
    model = Searcher(searches, tool)
    agent = create_monitoring_agent()
    deps = MonitoringDeps(clients=clients(fail), search_budget=budget)
    with agent.override(model=FunctionModel(model)):
        await agent.run("Tell me when version 2 ships.", deps=deps)
    return model, deps


@pytest.mark.asyncio
@pytest.mark.parametrize("tool", SEARCH_TOOLS)
async def test_searches_past_the_budget_are_refused_without_calling_the_provider(tool):
    model, deps = await run(SEARCH_BUDGET + 3, tool=tool)
    assert provider(deps, tool).await_count == SEARCH_BUDGET
    assert deps.searches == SEARCH_BUDGET
    last = returns(model.seen[-1], tool)
    refused = [p for p in last if not isinstance(p.content, list)]
    assert len(refused) == 3
    assert all(SEARCH_BUDGET_SPENT in str(p.content) for p in refused)


@pytest.mark.asyncio
@pytest.mark.parametrize("tool", SEARCH_TOOLS)
@pytest.mark.parametrize("fail", ["api", "unreadable", "wrong_shape"])
async def test_a_search_that_returned_nothing_does_not_spend_the_budget(tool, fail):
    model, deps = await run(SEARCH_BUDGET + 2, tool=tool, fail=fail)
    assert provider(deps, tool).await_count == SEARCH_BUDGET + 2
    assert deps.searches == deps.searches_in_flight == 0
    # Each failure came back to the model as an error; the run finished normally.
    assert all(not isinstance(p.content, list) for p in returns(model.seen[-1], tool))


@pytest.mark.asyncio
async def test_twitter_key_is_bound_to_its_own_origin(monkeypatch):
    monkeypatch.delenv("TWITTERIO_API_KEY", raising=False)
    monkeypatch.setenv("BLIPBIRD_API_KEY", " ")
    assert twitter_client() is None
    monkeypatch.setenv("TWITTERIO_API_KEY", "old")
    legacy = twitter_client()
    assert legacy is not None
    async with legacy:
        assert legacy.base_url.host == "api.twitterapi.io"
        assert legacy.headers["x-api-key"] == "old"

    monkeypatch.setenv("BLIPBIRD_API_KEY", " new ")
    client = twitter_client()
    assert client is not None
    async with client:
        assert client.base_url.host == "api.blipbird.com"
        assert client.headers["x-api-key"] == "new"
        assert not client.follow_redirects


@pytest.mark.asyncio
async def test_twitter_reads_one_page_and_refunds_a_missing_tweets_field():
    calls = []

    def respond(req: httpx.Request):
        calls.append(req)
        tweet = {"text": "launch", "url": url(1), "author": {"userName": "dev"}}
        page = {"tweets": [tweet] * 11, "has_next_page": True, "next_cursor": "next"}
        return httpx.Response(200, json=page if len(calls) == 1 else {})

    async with httpx.AsyncClient(
        base_url="https://api.blipbird.com", transport=httpx.MockTransport(respond)
    ) as twitter:
        c = clients()
        c.twitter = twitter
        deps = MonitoringDeps(clients=c, search_budget=2)
        model = Searcher(2, "twitter_search")
        agent = create_monitoring_agent()
        with agent.override(model=FunctionModel(model)):
            await agent.run("Watch for a launch.", deps=deps)
    assert len(calls) == 2
    assert calls[0].url.path == "/twitter/tweet/advanced_search"
    assert dict(calls[0].url.params) == {"query": "q0", "queryType": "Latest"}
    first, second = returns(model.seen[-1], "twitter_search")
    assert isinstance(first.content, list) and len(first.content) == 10
    assert isinstance(first.content[0], TwitterSearchResult)
    assert first.content[0].author == "dev"
    assert isinstance(second.content, ToolError)
    assert deps.searches == 1


@pytest.mark.asyncio
async def test_concurrent_searches_in_one_response_cannot_overshoot():
    def burst(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        if sum(isinstance(m, ModelResponse) for m in messages) == 0:
            return ModelResponse(
                parts=[
                    ToolCallPart(tool_name=tool, args={"query": f"{tool}-{i}"})
                    for i in range(4)
                    for tool in SEARCH_TOOLS
                ]
            )
        return ModelResponse(
            parts=[
                ToolCallPart(
                    tool_name=info.output_tools[0].name,
                    args={"evidence": "done", "sources": [], "confidence": 50},
                )
            ]
        )

    agent = create_monitoring_agent()
    deps = MonitoringDeps(clients=clients(), search_budget=SEARCH_BUDGET)
    with agent.override(model=FunctionModel(burst)):
        await agent.run("Tell me when version 2 ships.", deps=deps)
    calls = sum(provider(deps, tool).await_count for tool in SEARCH_TOOLS)
    assert calls == deps.searches == SEARCH_BUDGET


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


def request_with(*parts) -> ModelRequest:
    return ModelRequest(parts=list(parts))


def tool_return(tool: str, content: object, call_id: str = "c1") -> ToolReturnPart:
    return ToolReturnPart(tool_name=tool, content=content, tool_call_id=call_id)


def called(tool: str = "parallel_search") -> ModelResponse:
    return ModelResponse(
        parts=[ToolCallPart(tool_name=tool, args={}, tool_call_id="c2")]
    )


def ran(tool: str = "fetch_url") -> ModelRequest:
    """The request carrying the result of a later tool call that ran."""
    return request_with(tool_return(tool, FetchResult(url=url(2)), "c2"))


@pytest.mark.parametrize(
    ("tool", "content", "field"),
    [
        (
            "perplexity_search",
            [
                PerplexitySearchResult(
                    title="t", url=url(1), snippet=LONG, date="2025-06-01"
                )
            ],
            "snippet",
        ),
        (
            "parallel_search",
            [ParallelSearchResult(title="t", url=url(1), excerpts=[LONG])],
            "excerpts",
        ),
        (
            "twitter_search",
            [
                TwitterSearchResult(
                    text=LONG,
                    author="a",
                    url=url(1),
                    likes=0,
                    retweets=0,
                    created_at="",
                )
            ],
            "text",
        ),
        (
            "fetch_url",
            FetchResult(url=url(1), content=LONG, content_length=len(LONG)),
            "content",
        ),
    ],
)
def test_every_kind_of_read_result_is_shortened_and_keeps_its_url(tool, content, field):
    messages = [request_with(tool_return(tool, content)), called(), ran()]
    (trimmed_request, *_) = trim_seen_results(messages)
    assert isinstance(trimmed_request, ModelRequest)
    part = trimmed_request.parts[0]
    assert isinstance(part, ToolReturnPart) and part.tool_call_id == "c1"
    kept = part.content[0] if isinstance(part.content, list) else part.content
    text = getattr(kept, field)
    text = text[0] if isinstance(text, list) else text
    assert len(text) <= TRIMMED_RESULT_CHARS + 1 and text.startswith("Version 2 ships")
    assert getattr(kept, "url") == url(1)
    if isinstance(kept, PerplexitySearchResult):
        assert kept.date == "2025-06-01"
    if isinstance(kept, FetchResult):
        assert kept.truncated is True and kept.content_length == len(LONG)


@pytest.mark.parametrize(
    "content",
    [
        ToolError(error=LONG),
        FetchResult(url=url(1), error=LONG),
        "plain text " + LONG,
        [],
    ],
)
def test_errors_and_other_returns_pass_through_unchanged(content):
    messages = [request_with(tool_return("fetch_url", content)), called(), ran()]
    (trimmed_request, *_) = trim_seen_results(messages)
    assert isinstance(trimmed_request, ModelRequest)
    part = trimmed_request.parts[0]
    assert isinstance(part, ToolReturnPart) and part.content == content


def test_results_stay_whole_until_the_model_acts_on_them():
    """A response that is retried (empty, cut off, invalid arguments, a rejected
    answer) did not act on the results before it; they go again whole."""
    result_request = request_with(
        tool_return(
            "parallel_search",
            [ParallelSearchResult(title="t", url=url(1), excerpts=[LONG])],
        )
    )
    retry = request_with(UserPromptPart(content="Please call a tool or answer."))
    invalid = request_with(
        ToolReturnPart(
            tool_name="parallel_search",
            content="query: field required",
            tool_call_id="c2",
            outcome="retried",
        )
    )
    retried = request_with(
        ToolReturnPart(
            tool_name="final_result",
            content="confidence must be at most 100",
            tool_call_id="c2",
            outcome="retried",
        )
    )
    failed = request_with(
        ToolReturnPart(
            tool_name="parallel_search",
            content="the tool failed",
            tool_call_id="c2",
            outcome="failed",
        )
    )
    for messages in (
        [result_request, ModelResponse(parts=[]), retry],
        [
            result_request,
            ModelResponse(parts=[TextPart(content="Let me check")]),
            retry,
        ],
        [result_request, called(), invalid],
        [result_request, called("final_result"), retried],
        [result_request, called(), failed],
    ):
        first = trim_seen_results(messages)[0]
        assert isinstance(first, ModelRequest)
        assert result(first.parts[0]).excerpts == [LONG]  # type: ignore[arg-type]
    acted = trim_seen_results([result_request, called(), ran()])[0]
    assert isinstance(acted, ModelRequest)
    assert len(result(acted.parts[0]).excerpts[0]) <= TRIMMED_RESULT_CHARS + 1  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_a_slot_held_by_a_running_search_is_not_reported_as_spent():
    """The last slot is held by a slow search that then fails: the sibling refused
    meanwhile is told to wait, not that the budget is spent, and gets the slot after."""

    async def slow_failure(**_):
        await asyncio.sleep(0.05)
        raise parallel.APIError("down", request=PROVIDER_REQUEST, body=None)

    def script(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        turn = sum(isinstance(m, ModelResponse) for m in messages)
        if turn == 0:
            return ModelResponse(
                parts=[
                    ToolCallPart(tool_name="parallel_search", args={"query": "a"}),
                    ToolCallPart(tool_name="perplexity_search", args={"query": "b"}),
                ]
            )
        if turn == 1:
            return ModelResponse(
                parts=[ToolCallPart(tool_name="perplexity_search", args={"query": "b"})]
            )
        return ModelResponse(
            parts=[
                ToolCallPart(
                    tool_name=info.output_tools[0].name,
                    args={"evidence": "done", "sources": [], "confidence": 50},
                )
            ]
        )

    agent = create_monitoring_agent()
    deps = MonitoringDeps(
        clients=clients(), search_budget=SEARCH_BUDGET, searches=SEARCH_BUDGET - 1
    )
    provider(deps, "parallel_search").side_effect = slow_failure
    with agent.override(model=FunctionModel(script)):
        result = await agent.run("Tell me when version 2 ships.", deps=deps)
    first, second = returns(result.all_messages(), "perplexity_search")
    assert isinstance(first.content, ToolError)
    assert first.content.error == SEARCH_BUDGET_BUSY
    assert isinstance(second.content, list)  # the refunded slot was used
    assert deps.searches == SEARCH_BUDGET and deps.searches_in_flight == 0


@pytest.mark.asyncio
async def test_an_exception_inside_a_search_gives_its_slot_back():
    deps = MonitoringDeps(search_budget=SEARCH_BUDGET)
    ctx = cast(RunContext[MonitoringDeps], SimpleNamespace(deps=deps))
    with pytest.raises(RuntimeError):
        async with _SearchSlot(ctx):
            raise RuntimeError("provider client bug")
    assert deps.searches == deps.searches_in_flight == 0


@pytest.mark.parametrize(
    "content",
    [ToolError(error=SEARCH_BUDGET_SPENT), FetchResult(url=url(2), error="timed out")],
)
def test_a_refusal_or_error_does_not_count_as_acting_on_earlier_results(content):
    earlier = request_with(
        tool_return(
            "parallel_search",
            [ParallelSearchResult(title="t", url=url(1), excerpts=[LONG])],
        )
    )
    failed = request_with(tool_return("parallel_search", content, "c2"))
    first = trim_seen_results([earlier, called(), failed])[0]
    assert isinstance(first, ModelRequest)
    assert result(first.parts[0]).excerpts == [LONG]  # type: ignore[arg-type]

"""Provider tools report failures to the model instead of failing the run."""

import json
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock

import httpx
import parallel
import perplexity
import pytest
from mem0.exceptions import RateLimitError as Mem0RateLimitError
from pydantic_ai import Agent
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
)
from pydantic_ai.models.function import AgentInfo, FunctionModel

from agent import create_research_agent
from models import (
    SYSTEM_MEMORY_AGENT_ID,
    SYSTEM_MEMORY_APP_ID,
    MonitoringDeps,
    MonitoringResponse,
    PerplexitySearchResult,
)
from prompts import SHARED_MEMORY_LINE, instructions
from tools import register_tools, shorten_old_search_results

FINAL = {
    "evidence": "Searched with the remaining tools.",
    "notification": None,
    "sources": [],
    "confidence": 50,
    "next_run": "2099-01-01T00:00:00Z",
    "topic": None,
}


def quota_error(module, status_code: int, cls_name: str) -> Exception:
    request = httpx.Request("POST", "https://provider.test/search")
    response = httpx.Response(status_code, request=request)
    return getattr(module, cls_name)("insufficient_quota", response=response, body=None)


# What mem0's free plan returns once its 30-day memory-add allowance ends (2026-11-25).
MEM0_PLAN_LIMIT = Mem0RateLimitError(
    "Adding memories on the free plan needs your own LLM key after the first 30 days.",
    error_code="429",
)


def run_tool_once(
    tool_name: str, clients, args: dict | None = None, scope: str = "watch"
) -> list[ToolReturnPart]:
    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        if len(messages) == 1:
            call = ToolCallPart(tool_name, args or {"query": "test"})
            return ModelResponse(parts=[call])
        return ModelResponse(parts=[ToolCallPart(info.output_tools[0].name, FINAL)])

    agent = Agent[MonitoringDeps, MonitoringResponse](
        FunctionModel(model), deps_type=MonitoringDeps, output_type=MonitoringResponse
    )
    register_tools(agent)
    result = agent.run_sync(
        "watch",
        deps=MonitoringDeps.model_construct(
            user_id="u", task_id="t", scope=scope, clients=clients
        ),
    )
    assert result.output.evidence == FINAL["evidence"]
    return [
        part
        for message in result.all_messages()
        for part in message.parts
        if isinstance(part, ToolReturnPart) and part.tool_name == tool_name
    ]


@pytest.mark.parametrize(
    ("tool_name", "error", "expected"),
    [
        (
            "perplexity_search",
            quota_error(perplexity, 401, "AuthenticationError"),
            "Perplexity search is unavailable (HTTP 401). Use another search tool.",
        ),
        (
            "parallel_search",
            quota_error(parallel, 429, "RateLimitError"),
            "Parallel search is unavailable (HTTP 429). Use another search tool.",
        ),
        (
            "twitter_search",
            httpx.ConnectTimeout("timed out"),
            "Twitter search is unavailable (ConnectTimeout). Use another search tool.",
        ),
        (
            "search_memories",
            MEM0_PLAN_LIMIT,
            "Memory search is unavailable (RateLimitError). Carry on without memory.",
        ),
        (
            "add_memory",
            MEM0_PLAN_LIMIT,
            "Memory storage is unavailable (RateLimitError). Carry on without memory.",
        ),
    ],
)
def test_provider_failure_becomes_tool_error(tool_name, error, expected):
    clients = SimpleNamespace(
        perplexity=SimpleNamespace(
            search=SimpleNamespace(create=AsyncMock(side_effect=error))
        ),
        parallel=SimpleNamespace(
            beta=SimpleNamespace(search=AsyncMock(side_effect=error))
        ),
        twitter=SimpleNamespace(get=AsyncMock(side_effect=error)),
        mem0=SimpleNamespace(
            search=AsyncMock(side_effect=error), add=AsyncMock(side_effect=error)
        ),
    )
    args = {"text": "note"} if tool_name == "add_memory" else None

    (tool_return,) = run_tool_once(tool_name, clients, args)

    assert expected in str(tool_return.content)


def test_search_memories_returns_only_memory_text_and_timestamps():
    hit = {
        "id": "m1",
        "memory": "Release notes appear on the GitHub releases page first.",
        "user_id": "u",
        "app_id": "t",
        "score": 0.9,
        "score_breakdown": {"semantic": 0.9},
        "categories": ["sources"],
        "created_at": "2026-11-01T00:00:00Z",
        "updated_at": "2026-11-02T00:00:00Z",
    }
    clients = SimpleNamespace(
        mem0=SimpleNamespace(search=AsyncMock(return_value={"results": [hit]}))
    )

    (tool_return,) = run_tool_once("search_memories", clients)

    assert json.loads(tool_return.model_response_str()) == [
        {
            "memory": hit["memory"],
            "created_at": "2026-11-01T00:00:00Z",
            "updated_at": "2026-11-02T00:00:00Z",
        }
    ]


# Watch runs and the research agent read and write different mem0 scopes.

WATCH_FILTER = {"AND": [{"user_id": "u"}, {"app_id": "t"}]}
SYSTEM_FILTER = {"agent_id": SYSTEM_MEMORY_AGENT_ID}


def mem0_clients(hits=None):
    return SimpleNamespace(
        mem0=SimpleNamespace(
            search=AsyncMock(return_value={"results": hits or []}),
            add=AsyncMock(return_value={"status": "PENDING"}),
        )
    )


def test_watch_search_stays_in_watch_scope_while_recall_is_off(monkeypatch):
    monkeypatch.delenv("SHARED_MEMORY_RECALL", raising=False)
    clients = mem0_clients()

    run_tool_once("search_memories", clients)

    clients.mem0.search.assert_awaited_once_with("test", filters=WATCH_FILTER, top_k=10)


def test_watch_search_covers_both_scopes_in_one_call_when_recall_is_on(monkeypatch):
    monkeypatch.setenv("SHARED_MEMORY_RECALL", "true")
    shared = {
        "memory": "Leaks break on macrumors.com.",
        "agent_id": SYSTEM_MEMORY_AGENT_ID,
    }
    own = {"memory": "This watch's source.", "user_id": "u", "app_id": "t"}
    clients = mem0_clients([own, shared])

    (tool_return,) = run_tool_once("search_memories", clients)

    clients.mem0.search.assert_awaited_once_with(
        "test", filters={"OR": [WATCH_FILTER, SYSTEM_FILTER]}, top_k=100
    )
    memories = json.loads(tool_return.model_response_str())
    assert [m.get("shared", False) for m in memories] == [False, True]


def test_recall_keeps_shared_hits_ranked_below_the_watchs_own(monkeypatch):
    monkeypatch.setenv("SHARED_MEMORY_RECALL", "true")
    own = [{"memory": f"own {i}", "app_id": "t"} for i in range(15)]
    shared = [
        {"memory": f"shared {i}", "agent_id": SYSTEM_MEMORY_AGENT_ID} for i in range(5)
    ]
    clients = mem0_clients(own + shared)

    (tool_return,) = run_tool_once("search_memories", clients)

    memories = json.loads(tool_return.model_response_str())
    assert [m["memory"] for m in memories] == [f"own {i}" for i in range(10)] + [
        f"shared {i}" for i in range(3)
    ]


def test_research_search_reads_only_shared_memory():
    clients = mem0_clients()

    run_tool_once("search_memories", clients, scope="system")

    clients.mem0.search.assert_awaited_once_with(
        "test", filters=SYSTEM_FILTER, top_k=10
    )


def test_research_writes_shared_memory_as_the_agent_without_a_user():
    clients = mem0_clients()

    run_tool_once("add_memory", clients, {"text": "Finding."}, scope="system")

    clients.mem0.add.assert_awaited_once_with(
        [{"role": "assistant", "content": "Finding."}],
        agent_id=SYSTEM_MEMORY_AGENT_ID,
        app_id=SYSTEM_MEMORY_APP_ID,
    )


def test_watch_writes_stay_in_watch_scope():
    clients = mem0_clients()

    run_tool_once("add_memory", clients, {"text": "Note."})

    clients.mem0.add.assert_awaited_once_with(
        [{"role": "user", "content": "Note."}], user_id="u", app_id="t"
    )


@pytest.mark.parametrize(("flag", "included"), [("true", True), ("", False)])
def test_shared_memory_prompt_line_follows_the_flag(monkeypatch, flag, included):
    monkeypatch.setenv("SHARED_MEMORY_RECALL", flag)
    assert (SHARED_MEMORY_LINE in instructions()) is included


def test_research_agent_has_the_monitoring_tools_and_returns_text():
    agent = create_research_agent()
    tools = set(agent._function_toolset.tools)
    assert {"search_memories", "add_memory", "perplexity_search", "fetch_url"} <= tools
    assert agent.output_type is str
    assert agent.model_settings == {"thinking": "high"}


@pytest.mark.parametrize(
    "text",
    [
        "Silver spot prices dipped below $40 in late November 2026.",
        "As of late November, no new advisories beyond the known ones.",
        "Claude Code released v2.1.331 on November 23.",
        "No new models since mid-November.",
    ],
)
def test_dated_status_is_refused_without_calling_mem0(text):
    clients = mem0_clients()

    (tool_return,) = run_tool_once("add_memory", clients, {"text": text})

    assert "Not stored" in str(tool_return.content)
    clients.mem0.add.assert_not_awaited()


@pytest.mark.parametrize(
    "text",
    [
        "The BLS jobs report comes out at 8:30am US Eastern on the first Friday of the month.",
        "USA Today articles require a subscription; search snippets carry the key facts.",
        "Applications open on November 1 every year.",
        "The Steam Summer Sale usually starts in late June.",
    ],
)
def test_undated_patterns_are_stored(text):
    clients = mem0_clients()

    run_tool_once("add_memory", clients, {"text": text})

    clients.mem0.add.assert_awaited_once()


def run_tool_calls(calls: list[tuple[str, dict]], clients) -> list[ToolReturnPart]:
    """Run the given tool calls in order in one watch run; return every tool result."""

    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        step = sum(isinstance(m, ModelResponse) for m in messages)
        if step < len(calls):
            return ModelResponse(parts=[ToolCallPart(*calls[step])])
        return ModelResponse(parts=[ToolCallPart(info.output_tools[0].name, FINAL)])

    agent = Agent[MonitoringDeps, MonitoringResponse](
        FunctionModel(model), deps_type=MonitoringDeps, output_type=MonitoringResponse
    )
    register_tools(agent)
    result = agent.run_sync(
        "watch",
        deps=MonitoringDeps.model_construct(
            user_id="u", task_id="t", scope="watch", recalled=[], clients=clients
        ),
    )
    return [
        part
        for message in result.all_messages()
        for part in message.parts
        if isinstance(part, ToolReturnPart) and part.tool_name != "final_result"
    ]


KNOWN = "Hypebeast drop section provides structured schedules for upcoming streetwear collection releases."
REPEAT = "Hypebeast drop section provides launch information for upcoming streetwear collections."


def test_a_repeat_of_a_recalled_memory_is_refused_until_marked_new():
    clients = mem0_clients(hits=[{"memory": KNOWN}])

    *_, refused, stored = run_tool_calls(
        [
            ("search_memories", {"query": "streetwear drops"}),
            ("add_memory", {"text": REPEAT}),
            ("add_memory", {"text": REPEAT, "adds_new_detail": True}),
        ],
        clients,
    )

    assert "already in memory" in str(refused.content)
    assert "Not stored" not in str(stored.content)
    clients.mem0.add.assert_awaited_once()


@pytest.mark.parametrize(
    "text",
    [
        "Highsnobiety drops page lists streetwear releases a week before Hypebeast does.",
        "Palace Skateboards releases roll out in the UK first on Fridays.",
    ],
)
def test_a_new_pattern_next_to_a_recalled_one_is_stored(text):
    clients = mem0_clients(hits=[{"memory": KNOWN}])

    run_tool_calls(
        [("search_memories", {"query": "streetwear"}), ("add_memory", {"text": text})],
        clients,
    )

    clients.mem0.add.assert_awaited_once()


def search_return(n: int, text: str = "x" * 1000) -> ModelRequest:
    return ModelRequest(
        parts=[
            ToolReturnPart(
                "perplexity_search",
                [
                    PerplexitySearchResult(
                        title=f"t{n}", url=f"https://s{n}.test", snippet=text
                    )
                ],
                tool_call_id=f"c{n}",
            )
        ]
    )


def first_results(messages: list[ModelMessage]) -> list[dict[str, Any]]:
    """The first result of each Perplexity return, as a dict."""
    results = []
    for m in messages:
        if isinstance(m, ModelRequest):
            for part in m.parts:
                if (
                    isinstance(part, ToolReturnPart)
                    and part.tool_name == "perplexity_search"
                ):
                    content = cast(list[Any], part.content)
                    first = content[0]
                    results.append(
                        first if isinstance(first, dict) else first.model_dump()
                    )
    return results


def snippets(messages: list[ModelMessage]) -> list[int]:
    return [len(r["snippet"]) for r in first_results(messages)]


def test_older_search_results_are_shortened_and_the_newest_two_stay_whole():
    memory = ModelRequest(
        parts=[ToolReturnPart("search_memories", "m" * 1000, tool_call_id="m")]
    )
    history = [
        search_return(1),
        memory,
        search_return(2),
        search_return(3),
        search_return(4),
    ]

    shortened = shorten_old_search_results(history)

    assert snippets(shortened) == [303, 303, 1000, 1000]
    assert first_results(shortened)[0]["url"] == "https://s1.test"
    # The run's own history is not changed in place.
    assert snippets(history) == [1000, 1000, 1000, 1000]


def test_research_searches_ask_perplexity_for_five_results(monkeypatch):
    create = AsyncMock(return_value=SimpleNamespace(results=[]))
    clients = SimpleNamespace(
        perplexity=SimpleNamespace(search=SimpleNamespace(create=create))
    )
    calls = 0

    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        nonlocal calls
        calls += 1
        if calls == 1:
            return ModelResponse(
                parts=[ToolCallPart("perplexity_search", {"query": "q"})]
            )
        return ModelResponse(parts=[TextPart("done")])

    monkeypatch.delenv("GEMINI_FALLBACK_API_KEY", raising=False)
    create_research_agent().run_sync(
        "r",
        model=FunctionModel(model),
        deps=MonitoringDeps.model_construct(scope="system", clients=clients),
    )

    create.assert_awaited_once_with(query="q", max_results=5)

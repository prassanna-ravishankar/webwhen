"""A watch run that reaches its budget answers from what it gathered, safely.

The watch agent here runs the real tools against fake clients, so what counts
as gathered evidence is decided by the production tool code.
"""

import json
import logging
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import markdown
import pytest
from a2a.helpers import get_data_parts, get_message_text
from a2a.types import TaskArtifactUpdateEvent, TaskState
from pydantic_ai import Agent, ToolOutput
from pydantic_ai.messages import ModelMessage, ModelResponse, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai.exceptions import UsageLimitExceeded
from pydantic_ai.usage import UsageLimits

import server
import tools
from models import Clients, Evidence, FetchResult, MonitoringDeps, MonitoringResponse
from salvage import SALVAGE_MARKER, _canonical, check_salvaged, evidence_digest
from server import ToraleAgentExecutor
from tests.test_server import RecordingQueue, make_context
from tools import register_tools

FOUND = "https://example.org/Launch-Notes"
REMEMBERED = "https://memory.example/older-post"
URL_ONLY = "https://bare.example/no-content"
DATED = "https://news.example/report"
BLOCKED = "https://blocked.example/page"

CALLS = [
    ("search_memories", {"query": "launch"}),
    ("fetch_url", {"url": BLOCKED}),
    ("perplexity_search", {"query": "launch"}),
]


def fake_clients(snippet: str = "Version 2 is planned.") -> Clients:
    parallel = MagicMock()
    parallel.beta.search = AsyncMock(
        return_value=SimpleNamespace(
            results=[
                SimpleNamespace(
                    title="Launch notes",
                    url=FOUND,
                    excerpts=["Version 2 ships on 1 March."],
                ),
                SimpleNamespace(title=None, url=URL_ONLY, excerpts=[]),
            ]
        )
    )
    mem0 = MagicMock()
    mem0.search = AsyncMock(
        return_value={"results": [{"memory": f"Announcements appear on {REMEMBERED}"}]}
    )
    perplexity = MagicMock()
    perplexity.search.create = AsyncMock(
        return_value=SimpleNamespace(
            results=[
                SimpleNamespace(
                    title="Report",
                    url=DATED,
                    snippet=snippet,
                    date="2025-06-01",
                    last_updated="2025-06-02",
                )
            ]
        )
    )
    return Clients(
        parallel=parallel, perplexity=perplexity, mem0=mem0, twitter=MagicMock()
    )


def searching_agent() -> Agent[MonitoringDeps, MonitoringResponse]:
    """A watch agent that recalls memory, tries a fetch, then searches until stopped."""

    def next_call(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        turn = sum(isinstance(m, ModelResponse) for m in messages)
        name, args = (
            CALLS[turn] if turn < len(CALLS) else ("parallel_search", {"query": "x"})
        )
        return ModelResponse(parts=[ToolCallPart(tool_name=name, args=args)])

    agent = Agent[MonitoringDeps, MonitoringResponse](
        FunctionModel(next_call),
        deps_type=MonitoringDeps,
        output_type=ToolOutput(MonitoringResponse),
    )
    register_tools(agent)
    return agent


def salvage_agent(
    answer: dict, prompts: list[str] | None = None
) -> Agent[None, MonitoringResponse]:
    def conclude(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        if prompts is not None:
            prompts.append(str(messages[-1].parts[-1].content))  # type: ignore[union-attr]
        return ModelResponse(
            parts=[ToolCallPart(tool_name=info.output_tools[0].name, args=answer)]
        )

    return Agent[None, MonitoringResponse](
        FunctionModel(conclude), output_type=ToolOutput(MonitoringResponse)
    )


def met(sources: list[str]) -> dict:
    return {
        "evidence": "Release notes give the date.",
        "sources": sources,
        "confidence": 80,
        "next_run": "2026-03-02T00:00:00Z",
        "notification": "Version 2 ships on 1 March.",
    }


@pytest.fixture(autouse=True)
def tight_budget(monkeypatch):
    monkeypatch.setattr(server, "MONITORING_USAGE_LIMITS", UsageLimits(request_limit=5))

    async def blocked(url: str) -> FetchResult:
        return FetchResult(url=url, error="URL blocked: private or internal address")

    monkeypatch.setattr(tools, "_fetch_and_extract", blocked)


async def run_watch(salvager) -> RecordingQueue:
    queue = RecordingQueue()
    executor = ToraleAgentExecutor(searching_agent(), salvage_agent=salvager)
    executor.clients = fake_clients()
    await executor.execute(make_context(), queue)
    return queue


def output(queue: RecordingQueue) -> dict:
    artifact = next(e for e in queue.events if isinstance(e, TaskArtifactUpdateEvent))
    return get_data_parts(artifact.artifact.parts)[0]


@pytest.mark.asyncio
async def test_salvage_citing_gathered_results_notifies(caplog):
    prompts: list[str] = []
    with caplog.at_level(logging.WARNING):
        queue = await run_watch(salvage_agent(met([FOUND]), prompts))

    assert queue.events[-1].status.state == TaskState.TASK_STATE_COMPLETED
    result = output(queue)
    assert result["notification"] == "Version 2 ships on 1 March."
    assert result["sources"] == [FOUND]
    assert result["activity"]  # the original run's tool calls are kept
    assert FOUND in prompts[0]
    assert REMEMBERED not in prompts[0] and BLOCKED not in prompts[0]
    assert URL_ONLY not in prompts[0]
    assert "Published: 2025-06-01" in prompts[0]
    assert "Updated: 2025-06-02" in prompts[0]
    assert f"{SALVAGE_MARKER} outcome=met" in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "sources",
    [
        pytest.param([], id="none"),
        pytest.param([REMEMBERED], id="only-in-memory"),
        pytest.param([BLOCKED], id="failed-fetch"),
        pytest.param([URL_ONLY], id="url-without-content"),
        pytest.param([FOUND.lower()], id="different-path-case"),
        pytest.param([FOUND + "/"], id="different-path"),
        pytest.param([FOUND, "https://elsewhere.example/rumour"], id="mixed"),
    ],
)
async def test_salvage_without_gathered_citations_is_inconclusive(caplog, sources):
    with caplog.at_level(logging.WARNING):
        queue = await run_watch(salvage_agent(met(sources)))

    assert queue.events[-1].status.state == TaskState.TASK_STATE_COMPLETED
    result = output(queue)
    assert result["notification"] is None
    assert result["next_run"] is None  # the backend reschedules a fallback run
    assert result["confidence"] == 0
    assert result["evidence"].startswith("Inconclusive")
    assert all(s == FOUND for s in result["sources"])
    assert f"{SALVAGE_MARKER} outcome=uncited" in caplog.text


@pytest.mark.asyncio
async def test_salvage_not_met_keeps_only_citable_sources(caplog):
    answer = met([FOUND, "https://[", REMEMBERED]) | {
        "notification": None,
        "evidence": "No date yet.",
    }
    with caplog.at_level(logging.WARNING):
        result = output(await run_watch(salvage_agent(answer)))

    assert result["notification"] is None
    assert result["evidence"] == "No date yet."
    assert result["sources"] == [FOUND]
    assert f"{SALVAGE_MARKER} outcome=not_met" in caplog.text


@pytest.mark.asyncio
async def test_failed_salvage_reports_the_budget_error(caplog):
    def broken(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        raise RuntimeError("model down")

    salvager = Agent[None, MonitoringResponse](
        FunctionModel(broken), output_type=ToolOutput(MonitoringResponse)
    )
    with caplog.at_level(logging.ERROR):
        queue = await run_watch(salvager)

    failure = queue.events[-1]
    assert failure.status.state == TaskState.TASK_STATE_FAILED
    details = json.loads(get_message_text(failure.status.message))
    assert details["error_type"] == "UsageLimitExceeded"
    assert f"{SALVAGE_MARKER} outcome=failed" in caplog.text


@pytest.mark.asyncio
async def test_without_a_salvage_agent_the_budget_error_is_reported():
    queue = await run_watch(None)
    details = json.loads(get_message_text(queue.events[-1].status.message))
    assert details["error_type"] == "UsageLimitExceeded"


def test_only_results_sent_to_the_salvage_request_are_citable():
    evidence = [
        Evidence(tool="parallel_search", url="https://a.example/1", text="x" * 300),
        Evidence(tool="parallel_search", url="https://b.example/2", text="y" * 300),
    ]
    digest, citable = evidence_digest(evidence, max_chars=400)

    assert citable == {"https://a.example/1"}
    assert "b.example" not in digest
    response = MonitoringResponse.model_validate(met(["https://b.example/2"]))
    assert check_salvaged(response, citable)[1] == "uncited"


def test_scheme_and_host_case_do_not_matter():
    response = MonitoringResponse.model_validate(
        met(["HTTPS://EXAMPLE.org/Launch-Notes"])
    )
    assert check_salvaged(response, {"https://example.org/Launch-Notes"})[1] == "met"


@pytest.mark.parametrize(
    ("url", "canonical"),
    [
        ("HTTPS://Example.ORG/A?", "https://example.org/A?"),
        ("https://x.org/A#Frag", "https://x.org/A#Frag"),
        ("https://x.org:8443/p", "https://x.org:8443/p"),
        ("https://user:Pw@x.org/a", None),
        ("https://x.org/a\nb", None),
        ("https://x.org/a b", None),
        (" https://x.org/a", None),
        ("https://x.org:port/", None),
        ("https://[fe80::1%25Eth0]/a", None),
        ("ftp://x.org/a", None),
        ("https://[", None),
    ],
)
def test_only_scheme_and_host_are_normalized(url, canonical):
    assert _canonical(url) == canonical


@pytest.mark.parametrize(
    "url",
    [
        "https://example.org\\Release",
        "https://example.org/a\\b",
        "https://example.org/café",
        "https://example.org/a<b>",
    ],
)
def test_urls_parsers_may_read_differently_are_rejected(url):
    assert _canonical(url) is None


def test_backslash_url_cannot_cite_a_differently_cased_result():
    response = MonitoringResponse.model_validate(met(["https://example.org\\release"]))
    assert check_salvaged(response, {"https://example.org\\Release"})[1] == "uncited"


PROSE_CASES = [
    ("Version 2 ships on 1 March, per the release notes.", "met"),
    ("Update: version 2 ships at 10:30 (UTC) on 1 March, 40% sooner.", "met"),
    ("Version 2 ships.\n\n- Date: 1 March\n- Price: $20", "met"),
    (f"Version 2 ships on 1 March. Source: {FOUND}.", "uncited"),
    (f"Version 2 ships ([notes]({FOUND})).", "uncited"),
    (f"Version 2 ships ([notes]({FOUND}_)).", "uncited"),
    (f"Version 2 ships ([notes]({FOUND}(draft))).", "uncited"),
    ("Version 2 ships ([notes](//uncited.example/claim)).", "uncited"),
    ("Version 2 ships ([notes](https&#58;//uncited.example/claim)).", "uncited"),
    (
        "Version 2 ships, see [notes][ref].\n\n[ref]: mailto:help@uncited.example",
        "uncited",
    ),
    (
        "Version 2 ships, see [notes][ref].\n\n[ref]: https:\\\\uncited.example",
        "uncited",
    ),
    ("Version 2 ships, see [notes].\n\n[notes]: //uncited.example", "uncited"),
    ("Version 2 ships ![x](https://uncited.example/p.png)", "uncited"),
    ("Version 2 ships <https://uncited.example/claim>", "uncited"),
    ("Version 2 ships <help@uncited.example>", "uncited"),
    ('Version 2 ships <a href="https://uncited.example">notes</a>.', "uncited"),
    ("Version 2 ships, write to help@uncited.example.", "uncited"),
    ("Version 2 ships, see www.uncited.example for more.", "uncited"),
    ("Version 2 ships: https://uncited.example/claim", "uncited"),
    ("Version 2 ships: mailto:help@uncited.example", "uncited"),
    ("Version 2 ships: javascript:alert(1)", "uncited"),
    ("Version 2 ships. See example.com/releases for details.", "uncited"),
    ("Version 2 ships, says Example.co.uk today.", "uncited"),
    ("Version 2 ships, e.g. on 1 March at 10.30, about 2.5 times faster.", "met"),
]


@pytest.mark.parametrize(("notification", "outcome"), PROSE_CASES)
def test_a_salvaged_notification_must_be_plain_prose(notification, outcome):
    """Citations travel only in the validated sources field, never in the text."""
    response = MonitoringResponse.model_validate(
        met([FOUND]) | {"notification": notification}
    )
    assert check_salvaged(response, {FOUND})[1] == outcome


@pytest.mark.parametrize(("notification", "_outcome"), PROSE_CASES)
def test_an_accepted_notification_renders_without_links(notification, _outcome):
    """Accepted text, run through the email formatter's Markdown call, has no link."""
    response = MonitoringResponse.model_validate(
        met([FOUND]) | {"notification": notification}
    )
    if check_salvaged(response, {FOUND})[1] != "met":
        return
    html = markdown.markdown(
        notification, extensions=["nl2br", "fenced_code", "tables"]
    )
    assert "<a" not in html and "href" not in html and "<img" not in html


def test_a_result_is_citable_only_when_it_fits_whole():
    long_title = Evidence(
        tool="perplexity_search", url="https://a.example/1", text="t" * 390
    )
    short = Evidence(tool="parallel_search", url="https://b.example/2", text="body")
    digest, citable = evidence_digest([long_title, short], max_chars=300)

    assert citable == {"https://b.example/2"}
    assert "a.example" not in digest


@pytest.mark.asyncio
async def test_a_result_with_a_blank_body_is_not_evidence():
    deps = MonitoringDeps(clients=fake_clients(snippet="   "))
    with pytest.raises(UsageLimitExceeded):
        await searching_agent().run(
            "x", deps=deps, usage_limits=UsageLimits(request_limit=3)
        )
    assert [e.tool for e in deps.evidence] == []  # memory, failed fetch, blank snippet

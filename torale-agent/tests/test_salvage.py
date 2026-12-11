"""A watch run that reaches its budget answers from what it gathered, safely."""

import json
import logging

import pytest
from a2a.helpers import get_data_parts, get_message_text
from a2a.types import TaskArtifactUpdateEvent, TaskState
from pydantic_ai import Agent, ToolOutput, capture_run_messages
from pydantic_ai.exceptions import UsageLimitExceeded
from pydantic_ai.messages import ModelMessage, ModelResponse, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai.usage import UsageLimits

import server
from models import MonitoringDeps, MonitoringResponse
from salvage import SALVAGE_MARKER, check_salvaged, evidence_digest
from server import ToraleAgentExecutor
from tests.test_server import RecordingQueue, make_context

GATHERED = "https://example.org/launch-notes"


def searching_agent() -> Agent[MonitoringDeps, MonitoringResponse]:
    """A watch agent that keeps searching until the run budget stops it."""

    def keep_searching(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        return ModelResponse(
            parts=[ToolCallPart(tool_name="web_search", args={"query": "launch"})]
        )

    agent = Agent[MonitoringDeps, MonitoringResponse](
        FunctionModel(keep_searching),
        deps_type=MonitoringDeps,
        output_type=ToolOutput(MonitoringResponse),
    )

    @agent.tool_plain
    def web_search(query: str) -> list[dict[str, str]]:
        return [{"url": GATHERED, "excerpt": "Version 2 ships on 1 March."}]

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
    monkeypatch.setattr(server, "MONITORING_USAGE_LIMITS", UsageLimits(request_limit=3))


async def run_watch(salvager) -> RecordingQueue:
    queue = RecordingQueue()
    executor = ToraleAgentExecutor(searching_agent(), salvage_agent=salvager)
    await executor.execute(make_context(), queue)
    return queue


def output(queue: RecordingQueue) -> dict:
    artifact = next(e for e in queue.events if isinstance(e, TaskArtifactUpdateEvent))
    return get_data_parts(artifact.artifact.parts)[0]


@pytest.mark.asyncio
async def test_salvage_citing_gathered_results_notifies(caplog):
    prompts: list[str] = []
    with caplog.at_level(logging.WARNING):
        queue = await run_watch(salvage_agent(met([GATHERED]), prompts))

    assert queue.events[-1].status.state == TaskState.TASK_STATE_COMPLETED
    result = output(queue)
    assert result["notification"] == "Version 2 ships on 1 March."
    assert result["sources"] == [GATHERED]
    assert result["activity"]  # the original run's tool calls are kept
    assert GATHERED in prompts[0]  # the salvage request saw the gathered evidence
    assert f"{SALVAGE_MARKER} outcome=met" in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "sources",
    [[], ["https://elsewhere.example/rumour"], [GATHERED, "https://x.example/"]],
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
    assert all(s == GATHERED for s in result["sources"])
    assert f"{SALVAGE_MARKER} outcome=uncited" in caplog.text


@pytest.mark.asyncio
async def test_salvage_not_met_passes_through(caplog):
    answer = met([]) | {"notification": None, "evidence": "No date yet."}
    with caplog.at_level(logging.WARNING):
        result = output(await run_watch(salvage_agent(answer)))

    assert result["notification"] is None
    assert result["evidence"] == "No date yet."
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


def test_citations_compare_normalized_urls():
    response = MonitoringResponse.model_validate(
        met(["HTTPS://Example.org/launch-notes/"])
    )
    _, outcome = check_salvaged(response, {GATHERED})
    assert outcome == "met"


def test_digest_is_capped():
    with capture_run_messages() as messages, pytest.raises(UsageLimitExceeded):
        searching_agent().run_sync("x", usage_limits=UsageLimits(request_limit=3))
    assert len(evidence_digest(messages, max_chars=50)) == 50

"""Unit and protocol integration tests for the A2A 1.x agent server."""

import json
import os
import subprocess
import sys
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from pydantic_ai.exceptions import UnexpectedModelBehavior
from a2a.client import ClientConfig, create_client
from a2a.helpers import get_data_parts, get_message_text, new_text_message
from a2a.server.events import Event, EventQueue
from a2a.types import (
    Role,
    SendMessageRequest,
    StreamResponse,
    Task,
    TaskArtifactUpdateEvent,
    TaskState,
    TaskStatusUpdateEvent,
)
from pydantic_ai.exceptions import FallbackExceptionGroup, ModelHTTPError
from pydantic_ai import Agent, RunContext
from pydantic_ai.models.test import TestModel
from pydantic_ai.toolsets import AbstractToolset, ToolsetTool
from pydantic_ai.usage import RunUsage

import server
from models import MonitoringResponse
from server import ToraleAgentExecutor, _build_mcp_toolsets


RESPONSE = MonitoringResponse(
    evidence="checked",
    sources=["https://example.com"],
    confidence=91,
    next_run="2026-08-09T12:00:00Z",
)


class RecordingQueue(EventQueue):
    def __init__(self):
        self.events = []

    async def enqueue_event(self, event: Event) -> None:
        self.events.append(event)


def make_context(metadata=None):
    message = new_text_message(
        "check the web",
        role=Role.ROLE_USER,
        task_id="a2a-task",
        context_id="context-1",
    )
    context = MagicMock()
    context.task_id = message.task_id
    context.context_id = message.context_id
    context.message = message
    context.metadata = (
        {"user_id": "user-1", "task_id": "watch-1"} if metadata is None else metadata
    )
    context.get_user_input.return_value = "check the web"
    return context


def successful_agent():
    result = SimpleNamespace(
        output=RESPONSE,
        all_messages=lambda: [],
        usage=RunUsage(requests=2, tool_calls=1, input_tokens=100, output_tokens=25),
    )
    agent = MagicMock()
    agent.run = AsyncMock(return_value=result)
    return agent


@pytest.mark.asyncio
async def test_success_emits_initial_task_before_updates():
    queue = RecordingQueue()
    executor = ToraleAgentExecutor(successful_agent())

    await executor.execute(make_context(), queue)

    assert isinstance(queue.events[0], Task)
    assert queue.events[0].status.state == TaskState.TASK_STATE_SUBMITTED
    assert isinstance(queue.events[1], TaskStatusUpdateEvent)
    assert queue.events[1].status.state == TaskState.TASK_STATE_WORKING
    assert isinstance(queue.events[2], TaskArtifactUpdateEvent)
    assert get_data_parts(queue.events[2].artifact.parts) == [
        RESPONSE.model_dump(mode="json")
    ]
    assert queue.events[3].status.state == TaskState.TASK_STATE_COMPLETED
    run_mock = cast(AsyncMock, executor.agent.run)
    assert run_mock.await_args is not None
    assert run_mock.await_args.kwargs["usage_limits"].request_limit == 20


@pytest.mark.asyncio
async def test_missing_metadata_emits_final_failed_status():
    queue = RecordingQueue()
    executor = ToraleAgentExecutor(successful_agent())

    await executor.execute(make_context(metadata={}), queue)

    assert isinstance(queue.events[0], Task)
    failure = queue.events[-1]
    assert failure.status.state == TaskState.TASK_STATE_FAILED
    details = json.loads(get_message_text(failure.status.message))
    assert details["error_type"] == "ConfigurationError"
    assert "user_id" in details["message"]
    assert "task_id" in details["message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [429, 503])
async def test_model_http_error_preserves_fallback_details(status_code):
    queue = RecordingQueue()
    agent = MagicMock()
    agent.run = AsyncMock(side_effect=ModelHTTPError(status_code, "gemini", "failed"))
    executor = ToraleAgentExecutor(agent)

    await executor.execute(make_context(), queue)

    failure = queue.events[-1]
    details = json.loads(get_message_text(failure.status.message))
    assert failure.status.state == TaskState.TASK_STATE_FAILED
    assert details["error_type"] == "ModelHTTPError"
    assert details["status_code"] == status_code
    assert details["model_name"] == "gemini"


@pytest.mark.asyncio
async def test_model_and_cheap_fallback_out_of_capacity_reports_the_last_error():
    queue = RecordingQueue()
    agent = MagicMock()
    agent.run = AsyncMock(
        side_effect=FallbackExceptionGroup(
            "All models from FallbackModel failed",
            [
                ModelHTTPError(429, "gemini", "quota"),
                ModelHTTPError(503, "gemini", "high demand"),
            ],
        )
    )
    executor = ToraleAgentExecutor(agent)

    await executor.execute(make_context(), queue)

    details = json.loads(get_message_text(queue.events[-1].status.message))
    assert details["error_type"] == "ModelHTTPError"
    assert details["status_code"] == 503


@pytest.mark.asyncio
async def test_cancel_is_terminal():
    queue = RecordingQueue()
    await ToraleAgentExecutor(successful_agent()).cancel(make_context(), queue)
    assert queue.events == [queue.events[0]]
    assert queue.events[0].status.state == TaskState.TASK_STATE_CANCELED


def test_no_mcp_metadata_allocates_nothing():
    assert _build_mcp_toolsets(None) == []
    assert _build_mcp_toolsets([]) == []


def test_mcp_entries_are_validated_and_configured(monkeypatch):
    monkeypatch.setenv("COMPOSIO_API_KEY", "secret")
    with patch("server.MCPToolset") as toolset:
        result = _build_mcp_toolsets(
            cast(
                list[dict],
                [
                    {"toolkit": "gmail", "url": "https://mcp.example/gmail"},
                    {"toolkit": "missing-url"},
                    "malformed",
                ],
            )
        )
    toolset.assert_called_once_with(
        "https://mcp.example/gmail",
        headers={"x-api-key": "secret"},
        id="gmail",
    )
    assert result == [toolset.return_value]


def test_shadow_builds_no_mcp_toolsets_with_a_key(monkeypatch):
    monkeypatch.setenv("COMPOSIO_API_KEY", "secret")
    monkeypatch.setenv("WEBWHEN_SHADOW", "true")
    with patch("server.MCPToolset") as toolset:
        result = _build_mcp_toolsets(
            [{"toolkit": "gmail", "url": "https://mcp.example/gmail"}]
        )

    assert result == []
    toolset.assert_not_called()


@pytest.mark.parametrize("telemetry, starts", [("false", True), ("true", False)])
def test_shadow_agent_starts_only_with_mem0_telemetry_off(telemetry, starts):
    env = {**os.environ, "WEBWHEN_SHADOW": "true", "MEM0_TELEMETRY": telemetry}
    result = subprocess.run(
        [sys.executable, "-c", "import server"], env=env, capture_output=True, text=True
    )

    assert (result.returncode == 0) is starts, result.stderr[-500:]
    if not starts:
        assert "MEM0_TELEMETRY=false" in result.stderr


class TrackingToolset(AbstractToolset[Any]):
    def __init__(self, *, fail=False):
        self.entered = False
        self.exited = False
        self.fail = fail

    @property
    def id(self):
        return "tracking"

    async def __aenter__(self):
        self.entered = True
        return self

    async def __aexit__(self, *args):
        self.exited = True

    async def get_tools(self, ctx: RunContext[Any]) -> dict[str, ToolsetTool[Any]]:
        del ctx
        if self.fail:
            raise RuntimeError("tool discovery failed")
        return {}

    async def call_tool(
        self,
        name: str,
        tool_args: dict[str, Any],
        ctx: RunContext[Any],
        tool: ToolsetTool[Any],
    ) -> Any:  # pragma: no cover
        raise AssertionError("no tools are registered")


@pytest.mark.asyncio
@pytest.mark.parametrize("fail", [False, True])
async def test_per_run_toolset_lifecycle_closes_on_success_and_failure(fail):
    toolset = TrackingToolset(fail=fail)
    agent = Agent(
        TestModel(custom_output_args=RESPONSE.model_dump(mode="json")),
        output_type=MonitoringResponse,
    )

    if fail:
        with pytest.raises(RuntimeError, match="tool discovery failed"):
            await agent.run("check", toolsets=[toolset])
    else:
        result = await agent.run("check", toolsets=[toolset])
        assert result.output == RESPONSE

    assert toolset.entered is True
    assert toolset.exited is True


@pytest.mark.asyncio
async def test_real_client_and_server_stream_structured_result():
    original_agent = server.executor.agent
    server.executor.agent = successful_agent()
    http_client = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=server.app),
        base_url="http://agent.test",
    )
    try:
        client = await create_client(
            "http://agent.test",
            ClientConfig(streaming=True, httpx_client=http_client),
        )
        request = SendMessageRequest(
            message=new_text_message("check", role=Role.ROLE_USER),
            metadata={"user_id": "user-1", "task_id": "watch-1"},
        )
        events: list[StreamResponse] = []
        async for event in client.send_message(request):
            events.append(event)

        assert events[0].HasField("task")
        assert any(event.HasField("artifact_update") for event in events)
        assert events[-1].status_update.status.state == TaskState.TASK_STATE_COMPLETED
        artifact_event = next(
            event for event in events if event.HasField("artifact_update")
        )
        assert get_data_parts(artifact_event.artifact_update.artifact.parts) == [
            RESPONSE.model_dump(mode="json")
        ]
    finally:
        server.executor.agent = original_agent
        await http_client.aclose()


def research_agent(output="Added 2 shared memories."):
    result = SimpleNamespace(
        output=output,
        usage=RunUsage(requests=5, tool_calls=4, input_tokens=900, output_tokens=60),
    )
    agent = MagicMock()
    agent.run = AsyncMock(return_value=result)
    return agent


@pytest.mark.asyncio
async def test_research_mode_runs_in_the_shared_scope_without_user_or_watch():
    queue = RecordingQueue()
    research = research_agent()
    monitoring = successful_agent()
    executor = ToraleAgentExecutor(monitoring, research)

    await executor.execute(make_context({"mode": "research"}), queue)

    monitoring.run.assert_not_awaited()
    deps = research.run.await_args.kwargs["deps"]
    assert (deps.scope, deps.user_id, deps.task_id) == ("system", "", "")
    assert (
        research.run.await_args.kwargs["usage_limits"] is server.RESEARCH_USAGE_LIMITS
    )
    artifact = next(e for e in queue.events if isinstance(e, TaskArtifactUpdateEvent))
    assert get_data_parts(artifact.artifact.parts) == [
        {"summary": "Added 2 shared memories."}
    ]
    assert queue.events[-1].status.state == TaskState.TASK_STATE_COMPLETED


@pytest.mark.asyncio
async def test_research_failure_is_reported_as_failed_task():
    queue = RecordingQueue()
    research = research_agent()
    research.run = AsyncMock(side_effect=RuntimeError("usage limit"))
    executor = ToraleAgentExecutor(successful_agent(), research)

    await executor.execute(make_context({"mode": "research"}), queue)

    final = queue.events[-1]
    assert final.status.state == TaskState.TASK_STATE_FAILED
    assert json.loads(get_message_text(final.status.message)) == {
        "error_type": "RuntimeError",
        "message": "usage limit",
    }


@pytest.mark.asyncio
async def test_hygiene_plan_runs_without_a_model_and_returns_the_plan():
    queue = RecordingQueue()
    monitoring = successful_agent()
    executor = ToraleAgentExecutor(monitoring, research_agent())
    executor.clients = cast(Any, SimpleNamespace(mem0="mem0"))
    plan = {
        "roster_size": 1,
        "kept": 2,
        "counts": {"gone": 1},
        "removals": [{"id": "m1"}],
        "consolidations": [],
        "consolidate_failed": [],
    }
    roster = [{"task_id": "w1", "user_id": "u1"}]

    with patch.object(
        server, "plan_hygiene", AsyncMock(return_value=plan)
    ) as plan_hygiene:
        await executor.execute(
            make_context(
                {
                    "mode": "hygiene_plan",
                    "roster": roster,
                    "previous_roster_size": 1.0,
                    "user_ids": ["u1"],
                }
            ),
            queue,
        )

    plan_hygiene.assert_awaited_once_with("mem0", roster, 1, ["u1"], None, [])
    monitoring.run.assert_not_awaited()
    artifact = next(e for e in queue.events if isinstance(e, TaskArtifactUpdateEvent))
    assert get_data_parts(artifact.artifact.parts) == [plan]
    assert queue.events[-1].status.state == TaskState.TASK_STATE_COMPLETED


@pytest.mark.asyncio
async def test_hygiene_apply_deletes_the_given_ids():
    queue = RecordingQueue()
    executor = ToraleAgentExecutor(successful_agent(), research_agent())
    executor.clients = cast(Any, SimpleNamespace(mem0="mem0"))

    with patch.object(
        server, "apply_hygiene", AsyncMock(return_value={"deleted": 2})
    ) as apply_hygiene:
        await executor.execute(
            make_context({"mode": "hygiene_apply", "memory_ids": ["m1", "m2"]}), queue
        )

    apply_hygiene.assert_awaited_once_with("mem0", ["m1", "m2"], [], None)
    assert queue.events[-1].status.state == TaskState.TASK_STATE_COMPLETED


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["hygiene_plan", "hygiene_apply"])
async def test_shadow_refuses_hygiene_without_touching_memory(monkeypatch, mode):
    monkeypatch.setenv("WEBWHEN_SHADOW", "true")
    queue = RecordingQueue()
    executor = ToraleAgentExecutor(successful_agent(), research_agent())
    executor.clients = cast(Any, SimpleNamespace(mem0="mem0"))

    with (
        patch.object(server, "plan_hygiene", AsyncMock()) as plan_hygiene,
        patch.object(server, "apply_hygiene", AsyncMock()) as apply_hygiene,
    ):
        await executor.execute(
            make_context({"mode": mode, "memory_ids": ["m1"]}), queue
        )

    plan_hygiene.assert_not_awaited()
    apply_hygiene.assert_not_awaited()
    assert queue.events[-1].status.state == TaskState.TASK_STATE_FAILED


@pytest.mark.asyncio
async def test_hygiene_plan_consolidates_only_when_asked():
    queue = RecordingQueue()
    executor = ToraleAgentExecutor(successful_agent(), research_agent())
    executor.clients = cast(Any, SimpleNamespace(mem0="mem0"))
    plan = {
        "roster_size": 1,
        "kept": 80,
        "counts": {"consolidate": 7},
        "removals": [],
        "consolidations": [],
        "consolidate_failed": [],
    }

    with patch.object(
        server, "plan_hygiene", AsyncMock(return_value=plan)
    ) as plan_hygiene:
        await executor.execute(
            make_context({"mode": "hygiene_plan", "roster": [], "consolidate": True}),
            queue,
        )

    assert plan_hygiene.await_args is not None
    assert plan_hygiene.await_args.args[4] is server.consolidate_notes


@pytest.mark.asyncio
async def test_hygiene_apply_passes_consolidations_and_the_run_id():
    queue = RecordingQueue()
    executor = ToraleAgentExecutor(successful_agent(), research_agent())
    executor.clients = cast(Any, SimpleNamespace(mem0="mem0"))
    consolidations = [{"user_id": "u1", "app_id": "w1", "summaries": ["s"]}]

    with patch.object(
        server, "apply_hygiene", AsyncMock(return_value={"deleted": 2})
    ) as apply_hygiene:
        await executor.execute(
            make_context(
                {
                    "mode": "hygiene_apply",
                    "memory_ids": [],
                    "consolidations": consolidations,
                    "run_id": 7.0,
                }
            ),
            queue,
        )

    apply_hygiene.assert_awaited_once_with("mem0", [], consolidations, 7)


@pytest.mark.asyncio
async def test_a_refused_hygiene_plan_is_reported_as_failed_task():
    queue = RecordingQueue()
    executor = ToraleAgentExecutor(successful_agent(), research_agent())
    executor.clients = cast(Any, SimpleNamespace(mem0="mem0"))

    with patch.object(
        server,
        "plan_hygiene",
        AsyncMock(side_effect=server.RosterError("empty roster")),
    ):
        await executor.execute(
            make_context({"mode": "hygiene_plan", "roster": []}), queue
        )

    final = queue.events[-1]
    assert final.status.state == TaskState.TASK_STATE_FAILED
    assert (
        json.loads(get_message_text(final.status.message))["error_type"]
        == "RosterError"
    )


@pytest.mark.asyncio
async def test_consolidation_falls_back_once_to_the_research_model():
    cheap, strong = MagicMock(), MagicMock()
    cheap.run = AsyncMock(side_effect=UnexpectedModelBehavior("retries exceeded"))
    strong.run = AsyncMock(
        return_value=SimpleNamespace(output=SimpleNamespace(summaries=["s"]))
    )

    with patch.object(
        server,
        "create_consolidation_agent",
        side_effect=lambda *a: strong if a else cheap,
    ) as factory:
        assert await server.consolidate_notes(["User wants daily checks."], []) == ["s"]

    assert [c.args for c in factory.call_args_list] == [(), (server.RESEARCH_MODEL,)]
    strong.run.assert_awaited_once()


@pytest.mark.asyncio
async def test_consolidation_refused_on_every_attempt_by_both_models_is_a_refusal():
    async def refused(prompt, deps):
        deps.refusals.extend(["dated summary"] * 3)
        raise UnexpectedModelBehavior("Exceeded maximum output retries (2)")

    failing = MagicMock()
    failing.run = AsyncMock(side_effect=refused)

    with (
        patch.object(server, "create_consolidation_agent", return_value=failing),
        pytest.raises(server.ConsolidationError, match="dated summary"),
    ):
        await server.consolidate_notes(["User wants daily checks."], [])


@pytest.mark.asyncio
async def test_an_empty_answer_from_the_fallback_stays_retryable():
    failing = MagicMock()
    failing.run = AsyncMock(side_effect=UnexpectedModelBehavior("empty response"))

    with (
        patch.object(server, "create_consolidation_agent", return_value=failing),
        pytest.raises(UnexpectedModelBehavior),
    ):
        await server.consolidate_notes(["User wants daily checks."], [])


@pytest.mark.asyncio
async def test_a_quota_error_on_the_fallback_after_refusals_stays_retryable():
    async def refused(prompt, deps):
        deps.refusals.extend(["dated summary"] * 3)
        raise UnexpectedModelBehavior("Exceeded maximum output retries (2)")

    cheap, strong = MagicMock(), MagicMock()
    cheap.run = AsyncMock(side_effect=refused)
    strong.run = AsyncMock(
        side_effect=ModelHTTPError(429, "gemini-3.5-flash", "exceeded your quota")
    )

    with (
        patch.object(
            server,
            "create_consolidation_agent",
            side_effect=lambda *a: strong if a else cheap,
        ),
        pytest.raises(ModelHTTPError),
    ):
        await server.consolidate_notes(["User wants daily checks."], [])

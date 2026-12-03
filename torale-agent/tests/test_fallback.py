"""A free-tier capacity error retries only that request on the paid key."""

import pytest
from pydantic_ai import Agent
from pydantic_ai.exceptions import FallbackExceptionGroup, ModelHTTPError
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.fallback import FallbackModel
from pydantic_ai.models.function import AgentInfo, FunctionModel

import agent as agent_module
from agent import (
    FreeKeyModel,
    PaidRetryModel,
    counting_quota_hits,
    create_monitoring_agent,
    create_research_agent,
    with_fallback,
)


def run_with_free_failure(status_code: int, *, fail_on_call: int = 2):
    """Run a three-request research loop whose free model fails one request."""
    calls: list[str] = []
    searches: list[str] = []

    def respond(messages: list[ModelMessage]) -> ModelResponse:
        turn = len([m for m in messages if isinstance(m, ModelResponse)])
        if turn < 2:
            return ModelResponse(parts=[ToolCallPart("search", {"query": f"q{turn}"})])
        return ModelResponse(parts=[TextPart("done")])

    def free(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        calls.append("free")
        if calls.count("free") == fail_on_call:
            raise ModelHTTPError(status_code, "gemini-free", "high demand")
        return respond(messages)

    def paid(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        calls.append("paid")
        return respond(messages)

    agent = Agent(with_fallback(FunctionModel(free), FunctionModel(paid)))

    @agent.tool_plain
    def search(query: str) -> str:
        searches.append(query)
        return "results"

    output = agent.run_sync("watch").output
    return output, calls, searches


@pytest.mark.parametrize("status_code", [429, 503])
def test_capacity_error_midway_retries_only_that_request_on_paid(status_code):
    output, calls, searches = run_with_free_failure(status_code)

    assert output == "done"
    # The second request fails on free and is answered by paid; the next
    # request goes back to free.
    assert calls == ["free", "free", "paid", "free"]
    assert searches == ["q0", "q1"]


def test_other_errors_do_not_fall_back():
    with pytest.raises(ModelHTTPError) as exc_info:
        run_with_free_failure(400)

    assert exc_info.value.status_code == 400


def failing(status_code: int) -> FunctionModel:
    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        raise ModelHTTPError(status_code, "gemini", "failed")

    return FunctionModel(model)


def test_paid_billing_error_after_free_capacity_error_surfaces_as_is():
    agent = Agent(with_fallback(failing(503), failing(402)))

    with pytest.raises(ModelHTTPError) as exc_info:
        agent.run_sync("watch")

    assert exc_info.value.status_code == 402


def test_both_keys_out_of_capacity_raises_a_group_ending_with_paid_error():
    agent = Agent(with_fallback(failing(429), failing(503)))

    with pytest.raises(FallbackExceptionGroup) as exc_info:
        agent.run_sync("watch")

    assert [str(e) for e in exc_info.value.exceptions] == [
        str(ModelHTTPError(429, "gemini", "failed")),
        str(ModelHTTPError(503, "gemini", "failed")),
    ]


def test_fallback_is_off_without_a_fallback_key(monkeypatch):
    monkeypatch.delenv("GEMINI_FALLBACK_API_KEY", raising=False)

    agent = create_monitoring_agent("google:gemini-3.5-flash-lite")

    assert agent.model == "google:gemini-3.5-flash-lite"


def test_fallback_key_wraps_gemini_in_a_fallback_model(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "free-key")
    monkeypatch.setenv("GEMINI_FALLBACK_API_KEY", "paid-key")

    agent = create_monitoring_agent("google:gemini-3.5-flash-lite")

    assert isinstance(agent.model, FallbackModel)
    assert [m.model_name for m in agent.model.models] == [
        "gemini-3.5-flash-lite",
        "gemini-3.5-flash-lite",
    ]


def answering(calls: list[str], name: str, failures: list[int]) -> FunctionModel:
    """A model that fails with each status in `failures`, then answers."""

    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        calls.append(name)
        if failures:
            raise ModelHTTPError(failures.pop(0), name, "failed")
        return ModelResponse(parts=[TextPart(name)])

    return FunctionModel(model)


@pytest.fixture
def pauses(monkeypatch):
    slept: list[float] = []

    async def sleep(seconds: float) -> None:
        slept.append(seconds)

    monkeypatch.setattr(agent_module.asyncio, "sleep", sleep)
    return slept


def run_chain(free: list[int], paid: list[int], cheap: list[int]):
    calls: list[str] = []
    model = with_fallback(
        FreeKeyModel(answering(calls, "free", free)),
        PaidRetryModel(answering(calls, "paid", paid)),
        answering(calls, "cheap", cheap),
    )
    with counting_quota_hits("test") as capacity:
        output = Agent(model).run_sync("watch").output
    return output, calls, capacity.quota_hits


def test_paid_quota_error_is_retried_twice_with_backoff_then_the_cheap_model_answers(
    pauses,
):
    output, calls, hits = run_chain([429], [429, 429, 429], [])

    assert output == "cheap"
    assert calls == ["free", "paid", "paid", "paid", "cheap"]
    assert len(pauses) == 2 and 2.0 <= pauses[0] <= 6.0 and 4.0 <= pauses[1] <= 12.0
    assert hits == 4


def test_paid_high_demand_is_retried_once_after_a_short_pause(pauses):
    output, calls, hits = run_chain([503], [503], [])

    assert output == "paid"
    assert calls == ["free", "paid", "paid"]
    assert len(pauses) == 1 and pauses[0] <= 1.5
    assert hits == 0


def test_paid_billing_error_is_not_retried(pauses):
    with pytest.raises(ModelHTTPError) as exc_info:
        run_chain([429], [402], [])

    assert exc_info.value.status_code == 402
    assert pauses == []


def test_research_falls_back_to_the_paid_key_then_the_cheap_model(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "free-key")
    monkeypatch.setenv("GEMINI_FALLBACK_API_KEY", "paid-key")

    agent = create_research_agent()

    assert isinstance(agent.model, FallbackModel)
    assert [m.model_name for m in agent.model.models] == [
        "gemini-3.5-flash",
        "gemini-3.5-flash",
        "gemini-3.5-flash-lite",
    ]
    assert isinstance(agent.model.models[1], PaidRetryModel)


def run_loop(free_status: int | None):
    """Run a three-request tool loop whose free key fails the first request."""
    calls: list[str] = []
    failures = [] if free_status is None else [free_status]

    def respond(name: str):
        def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
            calls.append(name)
            if name == "free" and failures:
                raise ModelHTTPError(failures.pop(0), "gemini-free", "failed")
            turn = len([m for m in messages if isinstance(m, ModelResponse)])
            if turn < 2:
                return ModelResponse(parts=[ToolCallPart("search", {"query": "q"})])
            return ModelResponse(parts=[TextPart("done")])

        return FunctionModel(model)

    agent = Agent(
        with_fallback(FreeKeyModel(respond("free")), PaidRetryModel(respond("paid")))
    )

    @agent.tool_plain
    def search(query: str) -> str:
        return "results"

    with counting_quota_hits("test") as capacity:
        agent.run_sync("watch")
    return calls, capacity


def test_a_free_key_quota_error_skips_the_free_key_for_the_rest_of_the_run():
    calls, capacity = run_loop(429)

    assert calls == ["free", "paid", "paid", "paid"]
    assert capacity.free_exhausted and capacity.quota_hits == 1


def test_a_free_key_high_demand_error_tries_the_free_key_again_next_request():
    calls, capacity = run_loop(503)

    assert calls == ["free", "paid", "free", "free"]
    assert not capacity.free_exhausted


def test_the_next_run_asks_the_free_key_again():
    run_loop(429)
    calls, _ = run_loop(None)

    assert calls == ["free", "free", "free"]

"""One Gemini key: a capacity error is retried with backoff, then the cheap model answers."""

import pytest
from pydantic_ai import Agent
from pydantic_ai.exceptions import FallbackExceptionGroup, ModelHTTPError
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.fallback import FallbackModel
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai.models.google import GoogleModel

import agent as agent_module
from agent import (
    RetryModel,
    counting_quota_hits,
    create_monitoring_agent,
    create_research_agent,
    with_fallback,
)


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


def run_chain(main: list[int], cheap: list[int]):
    calls: list[str] = []
    model = with_fallback(
        RetryModel(answering(calls, "main", main)),
        RetryModel(answering(calls, "cheap", cheap), retries={}),
    )
    with counting_quota_hits("test") as capacity:
        output = Agent(model).run_sync("watch").output
    return output, calls, capacity.quota_hits


def test_quota_error_is_retried_twice_with_backoff_then_the_cheap_model_answers(
    pauses,
):
    output, calls, hits = run_chain([429, 429, 429], [])

    assert output == "cheap"
    assert calls == ["main", "main", "main", "cheap"]
    assert len(pauses) == 2 and 2.0 <= pauses[0] <= 6.0 and 4.0 <= pauses[1] <= 12.0
    assert hits == 3


def test_high_demand_is_retried_once_after_a_short_pause(pauses):
    output, calls, hits = run_chain([503], [])

    assert output == "main"
    assert calls == ["main", "main"]
    assert len(pauses) == 1 and pauses[0] <= 1.5
    assert hits == 0


def test_billing_error_is_not_retried_and_does_not_fall_back(pauses):
    with pytest.raises(ModelHTTPError) as exc_info:
        run_chain([402], [])

    assert exc_info.value.status_code == 402
    assert pauses == []


def test_both_out_of_capacity_raises_a_group_ending_with_the_cheap_models_error(
    pauses,
):
    with pytest.raises(FallbackExceptionGroup) as exc_info:
        run_chain([429, 429, 429], [503])

    errors = exc_info.value.exceptions
    assert all(isinstance(e, ModelHTTPError) for e in errors)
    assert [e.status_code for e in errors if isinstance(e, ModelHTTPError)] == [
        429,
        503,
    ]


def test_every_429_is_counted_once_on_a_chain_and_on_a_bare_model(pauses):
    calls: list[str] = []
    with counting_quota_hits("test") as chained:
        with pytest.raises(FallbackExceptionGroup):
            Agent(
                with_fallback(
                    RetryModel(answering(calls, "main", [429, 429, 429])),
                    RetryModel(answering(calls, "cheap", [429]), retries={}),
                )
            ).run_sync("watch")
    assert chained.quota_hits == 4

    with counting_quota_hits("test") as bare:
        with pytest.raises(ModelHTTPError):
            Agent(RetryModel(answering(calls, "main", [429, 429, 429]))).run_sync(
                "watch"
            )
    assert bare.quota_hits == 3


def test_capacity_error_midway_retries_only_that_request(pauses):
    """A run keeps its progress: only the failed request is sent again."""
    calls: list[str] = []
    searches: list[str] = []

    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        calls.append("main")
        if len(calls) == 2:
            raise ModelHTTPError(503, "gemini", "high demand")
        turn = len([m for m in messages if isinstance(m, ModelResponse)])
        if turn < 2:
            return ModelResponse(parts=[ToolCallPart("search", {"query": f"q{turn}"})])
        return ModelResponse(parts=[TextPart("done")])

    agent = Agent(RetryModel(FunctionModel(model)))

    @agent.tool_plain
    def search(query: str) -> str:
        searches.append(query)
        return "results"

    assert agent.run_sync("watch").output == "done"
    assert len(calls) == 4
    assert searches == ["q0", "q1"]


def key_of(model: object) -> str | None:
    """The API key a Gemini model sends, from its request headers."""
    assert isinstance(model, GoogleModel)
    headers = model.client.models._api_client._http_options.headers or {}
    return headers.get("x-goog-api-key")


def test_without_a_key_the_model_stays_a_name(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    agent = create_monitoring_agent("google:gemini-3.5-flash-lite")

    assert agent.model == "google:gemini-3.5-flash-lite"


def test_the_cheap_model_is_retried_on_the_one_key(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "paid-key")
    # Decoys: neither is ever sent.
    monkeypatch.setenv("GOOGLE_API_KEY", "decoy-key")
    monkeypatch.setenv("GEMINI_FALLBACK_API_KEY", "free-key")

    agent = create_monitoring_agent("google:gemini-3.5-flash-lite")

    assert isinstance(agent.model, RetryModel)
    assert agent.model.model_name == "gemini-3.5-flash-lite"
    assert key_of(agent.model.wrapped) == "paid-key"


def test_research_retries_then_falls_back_to_the_cheap_model_on_the_same_key(
    monkeypatch,
):
    monkeypatch.setenv("GEMINI_API_KEY", "paid-key")
    monkeypatch.setenv("GOOGLE_API_KEY", "decoy-key")

    agent = create_research_agent()

    assert isinstance(agent.model, FallbackModel)
    first, cheap = agent.model.models
    assert isinstance(first, RetryModel) and isinstance(cheap, RetryModel)
    assert cheap.retries == {}
    assert [first.model_name, cheap.model_name] == [
        "gemini-3.5-flash",
        "gemini-3.5-flash-lite",
    ]
    assert key_of(first.wrapped) == "paid-key"
    assert key_of(cheap.wrapped) == "paid-key"

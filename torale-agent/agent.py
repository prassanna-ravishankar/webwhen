"""webwhen watch agent factory."""

import asyncio
import os
import random
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Literal, cast

import logfire
from pydantic_ai import Agent, ModelRetry, NativeOutput, RunContext, ToolOutput
from pydantic_ai.capabilities import ProcessHistory
from pydantic_ai.exceptions import ModelHTTPError
from pydantic_ai.messages import ModelMessage, ModelResponse
from pydantic_ai.models import Model, ModelRequestParameters
from pydantic_ai.models.fallback import FallbackModel
from pydantic_ai.models.google import GoogleModel, GoogleModelSettings
from pydantic_ai.profiles import ModelProfile
from pydantic_ai.profiles.google import google_model_profile
from pydantic_ai.profiles.openai import openai_model_profile
from pydantic_ai.providers.google import GoogleProvider
from pydantic_ai.models.wrapper import WrapperModel
from pydantic_ai.settings import ModelSettings, ThinkingLevel

from budget import search_budget_note, trim_seen_results
from hygiene import ConsolidationError, check_summaries
from models import (
    DEFAULT_MODEL,
    RESEARCH_MODEL,
    ConsolidatedNotes,
    MonitoringDeps,
    MonitoringResponse,
)
from prompts import (
    CONSOLIDATION_PROMPT,
    instructions,
    research_instructions,
    salvage_instructions,
)
from tools import register_tools

OutputMode = Literal["tool", "native"]

# Free-tier Gemini is out of capacity: rate limited or "high demand".
CAPACITY_STATUS_CODES = frozenset({429, 503})
# A consolidation answer refused by check_summaries is sent back this many times.
CONSOLIDATION_RETRIES = 2


# The paid key's retries per capacity status, and the base pause before the
# first one: an exceeded quota backs off longer than a brief "high demand".
PAID_RETRIES = {429: (2, 4.0), 503: (1, 1.0)}


@dataclass
class RunCapacity:
    """What one run has learned about Gemini capacity; see counting_quota_hits."""

    # 429 answers seen, on either key.
    quota_hits: int = 0
    # The free key answered 429: the rest of the run goes straight to paid.
    free_exhausted: bool = False


_capacity: ContextVar[RunCapacity | None] = ContextVar("capacity", default=None)


@contextmanager
def counting_quota_hits(run: str) -> Iterator[RunCapacity]:
    """Track the run's capacity and log its 429 count if there were any."""
    capacity = RunCapacity()
    token = _capacity.set(capacity)
    try:
        yield capacity
    finally:
        _capacity.reset(token)
        if capacity.quota_hits:
            logfire.warn(
                "{run} run hit quota {quota_hits} times",
                run=run,
                quota_hits=capacity.quota_hits,
            )


class FreeKeyExhausted(Exception):
    """The free key already answered 429 in this run, so it is not asked again."""


def _status(exc: Exception) -> int | None:
    return exc.status_code if isinstance(exc, ModelHTTPError) else None


def _note_quota_hit(exc: Exception) -> None:
    if _status(exc) == 429 and (capacity := _capacity.get()) is not None:
        capacity.quota_hits += 1


def is_capacity_error(exc: Exception) -> bool:
    _note_quota_hit(exc)
    return isinstance(exc, FreeKeyExhausted) or _status(exc) in CAPACITY_STATUS_CODES


class FreeKeyModel(WrapperModel):
    """The free key, skipped for the rest of a run once it answers 429."""

    async def request(
        self,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        model_request_parameters: ModelRequestParameters,
    ) -> ModelResponse:
        capacity = _capacity.get()
        if capacity is not None and capacity.free_exhausted:
            raise FreeKeyExhausted("free key out of quota for this run")
        try:
            return await self.wrapped.request(
                messages, model_settings, model_request_parameters
            )
        except ModelHTTPError as e:
            if e.status_code == 429 and capacity is not None:
                capacity.free_exhausted = True
            raise


class PaidRetryModel(WrapperModel):
    """Retry a request the paid key has no capacity for, with jittered backoff.

    The free key gets one try per request (FallbackModel moves on at once); the
    paid key is the last full-strength answer, so it waits and tries again.
    """

    async def request(
        self,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        model_request_parameters: ModelRequestParameters,
    ) -> ModelResponse:
        retry = 0
        while True:
            try:
                return await self.wrapped.request(
                    messages, model_settings, model_request_parameters
                )
            except ModelHTTPError as e:
                retries, delay = PAID_RETRIES.get(e.status_code, (0, 0.0))
                if retry >= retries:
                    raise
                _note_quota_hit(e)
                retry += 1
                await asyncio.sleep(delay * 2 ** (retry - 1) * random.uniform(0.5, 1.5))


def with_fallback(primary: Model | str, *fallbacks: Model) -> FallbackModel:
    """Retry only the failed request on each fallback, so the run keeps its progress."""
    return FallbackModel(primary, *fallbacks, fallback_on=is_capacity_error)


def _model_and_settings(
    model_id: str, thinking_level: str | None
) -> tuple[Model | str, GoogleModelSettings | None, ModelProfile | None]:
    """Resolve the model (with paid fallback), its thinking settings and profile."""
    model_settings = None
    model_lower = model_id.lower()
    model_name = model_lower.partition(":")[2]
    model_profile = None
    if model_lower.startswith("google:"):
        model_profile = google_model_profile(model_name) or ModelProfile()
        if model_profile.get("supports_thinking", False):
            default_level = (
                "minimal" if model_name == DEFAULT_MODEL.partition(":")[2] else "high"
            )
            level = thinking_level or os.getenv("MODEL_THINKING_LEVEL") or default_level
            if level not in {"minimal", "low", "medium", "high"}:
                raise ValueError(f"Unsupported thinking level: {level}")
            if (
                level == "minimal"
                and model_profile.get("thinking_always_enabled", False)
                and model_profile.get("google_supports_thinking_level", False)
            ):
                raise ValueError(
                    f"Thinking level minimal is not supported by {model_name}"
                )
            # Pydantic AI translates unified thinking effort into each Gemini
            # model's native thinking level or token budget.
            model_settings = GoogleModelSettings(thinking=cast(ThinkingLevel, level))
        elif thinking_level is not None:
            raise ValueError(f"Thinking is not supported by {model_name}")
    elif model_lower.startswith("openai-chat:"):
        model_profile = openai_model_profile(model_name)

    model: Model | str = model_id
    # The paid Gemini key answers any request the free key has no capacity for,
    # retrying with backoff; if it still has none, the cheap model answers.
    fallback_api_key = os.getenv("GEMINI_FALLBACK_API_KEY")
    if fallback_api_key and model_lower.startswith("google:"):
        paid = GoogleProvider(api_key=fallback_api_key)
        same = model_id.partition(":")[2]
        fallbacks: list[Model] = [PaidRetryModel(GoogleModel(same, provider=paid))]
        cheap_name = DEFAULT_MODEL.partition(":")[2]
        if model_name != cheap_name:
            fallbacks.append(GoogleModel(cheap_name, provider=paid))
        model = with_fallback(FreeKeyModel(model_id), *fallbacks)
    return model, model_settings, model_profile


def create_monitoring_agent(
    model_id: str = DEFAULT_MODEL,
    thinking_level: str | None = None,
    output_mode: OutputMode | None = None,
) -> Agent[MonitoringDeps, MonitoringResponse]:
    """Create a monitoring agent with the specified model and all tools registered."""
    model, model_settings, model_profile = _model_and_settings(model_id, thinking_level)

    selected_output_mode = output_mode or os.getenv("MODEL_OUTPUT_MODE") or "tool"
    if selected_output_mode not in {"tool", "native"}:
        raise ValueError(f"Unsupported output mode: {selected_output_mode}")
    if selected_output_mode == "native" and not (
        model_profile and model_profile.get("supports_json_schema_output", False)
    ):
        raise ValueError(f"Native structured output is not supported by {model_id}")
    output_type = (
        NativeOutput(MonitoringResponse)
        if selected_output_mode == "native"
        else ToolOutput(MonitoringResponse)
    )

    agent = Agent[MonitoringDeps, MonitoringResponse](
        model,
        deps_type=MonitoringDeps,
        output_type=output_type,
        instructions=[instructions, search_budget_note],
        # Results the model has read are shortened in later requests (budget.py).
        capabilities=[ProcessHistory(trim_seen_results)],
        retries=3,
        model_settings=model_settings,
        # Resolve provider credentials at run time, not module import. This
        # keeps health checks, tests, and clean CI imports credential-free.
        defer_model_check=True,
        # Pydantic AI 2 defaults to `graceful`, which can execute more queued
        # tool calls after final output. Keep the v1 monitoring semantics.
        end_strategy="early",
    )

    register_tools(agent)

    return agent


def create_research_agent(
    model_id: str = RESEARCH_MODEL, thinking_level: str | None = "high"
) -> Agent[MonitoringDeps, str]:
    """Create the nightly research agent: same tools, a different goal.

    It thinks harder than a watch run: it runs once a night and has to judge
    what is worth learning, so minimal thinking writes shallow memories.

    It reads the day's watch runs and writes general findings about how
    information moves to the shared memory scope.
    """
    model, model_settings, _ = _model_and_settings(model_id, thinking_level)
    agent = Agent[MonitoringDeps, str](
        model,
        deps_type=MonitoringDeps,
        output_type=str,
        instructions=research_instructions,
        retries=3,
        model_settings=model_settings,
        defer_model_check=True,
    )
    register_tools(agent)
    return agent


@dataclass
class ConsolidationDeps:
    """What a consolidation answer is checked against: see hygiene.check_summaries."""

    notes: list[str]
    staying: list[str]
    # Every reason the validator refused an answer in this run.
    refusals: list[str] = field(default_factory=list)

    @property
    def refused(self) -> bool:
        """Every attempt in the run reached the validator and was refused, so the
        model could not meet the rules (rather than giving no usable answer)."""
        return len(self.refusals) > CONSOLIDATION_RETRIES


def create_salvage_agent(
    model_id: str = DEFAULT_MODEL,
    thinking_level: str | None = None,
) -> Agent[None, MonitoringResponse]:
    """One tool-free request that answers a watch from evidence a run already gathered."""
    model, model_settings, _ = _model_and_settings(model_id, thinking_level)
    return Agent[None, MonitoringResponse](
        model,
        output_type=ToolOutput(MonitoringResponse),
        instructions=salvage_instructions,
        retries=2,
        model_settings=model_settings,
        defer_model_check=True,
    )


def create_consolidation_agent(
    model_id: str = DEFAULT_MODEL,
) -> Agent[ConsolidationDeps, ConsolidatedNotes]:
    """One tool-free call that rewrites a watch's over-cap notes into a few summaries.

    An answer that fails check_summaries goes back to the model with the reason,
    up to CONSOLIDATION_RETRIES times.
    """
    model, model_settings, _ = _model_and_settings(model_id, None)
    agent = Agent[ConsolidationDeps, ConsolidatedNotes](
        model,
        deps_type=ConsolidationDeps,
        output_type=ConsolidatedNotes,
        instructions=CONSOLIDATION_PROMPT,
        retries=CONSOLIDATION_RETRIES,
        model_settings=model_settings,
        defer_model_check=True,
    )

    @agent.output_validator
    def checked(
        ctx: RunContext[ConsolidationDeps], output: ConsolidatedNotes
    ) -> ConsolidatedNotes:
        try:
            check_summaries(output.summaries, ctx.deps.notes, ctx.deps.staying)
        except ConsolidationError as e:
            ctx.deps.refusals.append(str(e))
            raise ModelRetry(f"{e}. Rewrite the summaries to fix this.") from e
        return output

    return agent

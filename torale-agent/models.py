"""Shared data models for the monitoring agent."""

import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass
from typing import Literal

import httpx
from mem0 import AsyncMemoryClient
from parallel import AsyncParallel
from perplexity import AsyncPerplexity
from pydantic import BaseModel, ConfigDict, Field

DEFAULT_MODEL = "google:gemini-3.5-flash-lite"
# The nightly research run is one call a day and has to judge what is worth learning.
RESEARCH_MODEL = "google:gemini-3.5-flash"

# Shared knowledge of how information moves, written nightly by the research
# agent and readable by every watch once SHARED_MEMORY_RECALL is on.
SYSTEM_MEMORY_AGENT_ID = "webwhen-flow-map"
SYSTEM_MEMORY_APP_ID = "webwhen-system"


def shared_memory_recall() -> bool:
    return os.getenv("SHARED_MEMORY_RECALL", "").lower() == "true"


# The backend reads WEBWHEN_SHADOW as a pydantic bool; the agent accepts exactly
# the same strings, so the two services can never disagree about the mode.
_SHADOW_TRUE = frozenset({"1", "on", "t", "true", "y", "yes"})
_SHADOW_FALSE = frozenset({"0", "off", "f", "false", "n", "no"})


def shadow_mode() -> bool:
    """A shadow deployment reads shared memory but never writes or deletes it."""
    raw = os.getenv("WEBWHEN_SHADOW")
    if raw is None:
        return False
    if raw.lower() in _SHADOW_TRUE:
        return True
    if raw.lower() in _SHADOW_FALSE:
        return False
    raise ValueError(f"WEBWHEN_SHADOW must be a boolean, got {raw!r}")


class Summary(BaseModel):
    """One summary note and the instruction notes it carries."""

    text: str = Field(description="The summary note.")
    carries: list[int] = Field(
        default_factory=list,
        description="Numbers of the instruction notes this summary carries.",
    )


class ConsolidatedNotes(BaseModel):
    """One watch's over-cap notes, rewritten by the consolidation call."""

    summaries: list[Summary] = Field(
        max_length=8, description="At most 8 summary notes."
    )


class ToolAnnotations(BaseModel):
    """Passthrough MCP tool annotations. Unrendered in v1; forward-compat for write-tool UX."""

    readOnlyHint: bool | None = None
    destructiveHint: bool | None = None
    idempotentHint: bool | None = None


class ToolError(BaseModel):
    """Structured failure returned to the model when a tool cannot produce data."""

    error: str


class PerplexitySearchResult(BaseModel):
    """One result returned by Perplexity's search API."""

    title: str
    url: str
    snippet: str
    date: str | None = None
    last_updated: str | None = None


class ParallelSearchResult(BaseModel):
    """One result returned by Parallel's search API."""

    title: str
    url: str
    excerpts: list[str] = Field(default_factory=list)


class TwitterSearchResult(BaseModel):
    """One result returned by the Twitter search API."""

    text: str
    author: str
    url: str
    likes: int
    retweets: int
    created_at: str


class Evidence(BaseModel):
    """One web result a tool returned in this run, kept for the budget salvage."""

    tool: str
    url: str
    text: str


class FetchResult(BaseModel):
    """Content extracted from a URL, or a structured fetch failure."""

    url: str
    content: str | None = None
    content_length: int | None = None
    truncated: bool | None = None
    error: str | None = None


class ActivityStep(BaseModel):
    """A single step the agent took during monitoring.

    The backend wire contract is enforced by tests/test_backend_contract.py.
    """

    tool: str = Field(
        description="Tool name (e.g. perplexity_search, NOTION_SEARCH_NOTION_PAGE)"
    )
    detail: str = Field(description="Human-readable summary of what was done")
    connector_slug: str | None = Field(
        default=None,
        description="Toolkit slug (e.g. 'notion') for MCP tools, None for built-ins",
    )
    annotations: ToolAnnotations | None = Field(
        default=None,
        description="MCP tool annotations passthrough (readOnlyHint etc.)",
    )


class MonitoringResponse(BaseModel):
    """Response from monitoring check.

    The backend wire contract is enforced by tests/test_backend_contract.py.
    """

    evidence: str = Field(
        description="Internal reasoning and audit trail (not user-facing)"
    )
    sources: list[str] = Field(description="URLs backing the evidence")
    confidence: int = Field(ge=0, le=100, description="Confidence level 0-100")
    next_run: str | None = Field(
        default=None,
        description=(
            "ISO timestamp for the next check. Null is accepted for protocol compatibility "
            "but the backend converts it to a fallback run."
        ),
    )
    notification: str | None = Field(
        default=None,
        description="Markdown message for the user, or null if nothing to report",
    )
    topic: str | None = Field(
        default=None,
        description="A short, specific 3-5 word title for this monitor (e.g. 'iPhone 16 Release'), if one is needed.",
    )
    activity: list[ActivityStep] | None = Field(
        default=None,
        description="Steps the agent took during this run (tool calls made)",
    )


@dataclass
class Clients:
    """Async HTTP clients for external services."""

    parallel: AsyncParallel
    perplexity: AsyncPerplexity
    mem0: AsyncMemoryClient
    twitter: httpx.AsyncClient | None


def twitter_client() -> httpx.AsyncClient | None:
    """The compatibility endpoint accepts the same requests, with its own key."""
    key = os.getenv("BLIPBIRD_API_KEY", "").strip()
    if key:
        origin = "https://api.blipbird.com"
    else:
        origin = "https://api.twitterapi.io"
        key = os.getenv("TWITTERIO_API_KEY", "").strip()
    if not key:
        return None
    return httpx.AsyncClient(base_url=origin, headers={"X-API-Key": key}, timeout=15)


@asynccontextmanager
async def create_clients() -> AsyncIterator[Clients]:
    """Create and manage async HTTP client lifecycles."""
    async with (
        AsyncParallel() as parallel,
        AsyncPerplexity() as perplexity,
        AsyncMemoryClient() as mem0,
        twitter_client() or nullcontext() as twitter,
    ):
        yield Clients(
            parallel=parallel, perplexity=perplexity, mem0=mem0, twitter=twitter
        )


class MonitoringDeps(BaseModel):
    """Dependencies for an agent run: whose memory it reads and writes, and clients.

    A watch run uses its user and watch scope; the research agent uses the
    shared system scope and has no user or watch.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    user_id: str = ""
    task_id: str = ""
    scope: Literal["watch", "system"] = "watch"
    clients: Clients | None = None
    # Memory texts returned by this run's searches, so add_memory can spot repeats.
    recalled: list[str] = Field(default_factory=list)
    # Web results returned by this run's search and fetch tools, in order. The
    # budget salvage answers from these and may cite only their URLs. Kept here,
    # not read from the message history, so trimming the history cannot widen
    # or narrow what counts as gathered.
    evidence: list[Evidence] = Field(default_factory=list)
    # Web searches this run may make (None: no budget) and has made.
    search_budget: int | None = None
    searches: int = 0
    searches_in_flight: int = 0

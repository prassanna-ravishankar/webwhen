"""Agent tool definitions: search, memory, fetch, and activity extraction."""

import asyncio
import json
import re
import socket
from ipaddress import ip_address
from typing import Any
from urllib.parse import urlparse

import httpx
import logfire
import parallel
import perplexity
from mem0.exceptions import MemoryError as Mem0Error
from pydantic_ai import Agent, RunContext
from pydantic_ai.messages import ModelResponse, ToolCallPart

from models import (
    SYSTEM_MEMORY_AGENT_ID,
    SYSTEM_MEMORY_APP_ID,
    ActivityStep,
    Clients,
    Evidence,
    FetchResult,
    MonitoringDeps,
    ParallelSearchResult,
    PerplexitySearchResult,
    ToolError,
    TwitterSearchResult,
    shadow_mode,
    shared_memory_recall,
)

_NO_CLIENTS = json.dumps({"error": "No context available"})
_NO_CLIENTS_ERROR = ToolError(error="No context available")


SEARCH_FALLBACK_HINT = "Use another search tool."
MEMORY_FALLBACK_HINT = "Carry on without memory."
# Shape of a successful mem0 add, so shadow runs see what production runs see.
SHADOW_MEMORY_ADD_RESULT = {"results": [{"event": "ADD", "status": "PENDING"}]}


def _provider_error(
    provider: str, e: Exception, hint: str = SEARCH_FALLBACK_HINT
) -> ToolError:
    """Report an external provider failure to the model instead of failing the run.

    A provider outage or exhausted quota should cost one tool call, not the
    whole watch execution; the model carries on with what is still available.
    """
    response = getattr(e, "response", None)
    status = getattr(e, "status_code", None) or getattr(response, "status_code", None)
    detail = f"HTTP {status}" if status else type(e).__name__
    # Stable span name so exhausted credits stay visible in Logfire even though
    # the run itself now succeeds.
    logfire.warn(
        "provider unavailable: {provider} {detail}",
        provider=provider,
        detail=detail,
        # Perplexity says insufficient_quota, mem0's plan limit reports quota_limit.
        billing="quota" in str(e) or status == 402,
    )
    return ToolError(error=f"{provider} is unavailable ({detail}). {hint}")


def _get_clients(ctx: RunContext[MonitoringDeps]) -> Clients | None:
    """Extract clients from context, returning None if unavailable."""
    return ctx.deps.clients if ctx.deps else None


PARALLEL_SEARCH_MAX_RESULTS = 10
PARALLEL_SEARCH_MAX_CHARS = 5000
PARALLEL_SEARCH_BETAS = ["search-extract-2025-10-10"]
PARALLEL_SEARCH_MAX_EXCERPTS = 2

FETCH_MAX_CHARS = 5000
FETCH_TIMEOUT = 15.0

TWITTER_SEARCH_MAX_RESULTS = 10

# mem0 search hits also carry ids, scores and categories the model never uses.
MEMORY_FIELDS = ("memory", "created_at", "updated_at")
MEMORY_TOP_K = 10
# Room for a few shared memories without crowding out the watch's own.
SHARED_MEMORY_TOP_K = 3
# Shared memories rarely outscore a watch's own, so a recall search asks for a
# wider window and keeps up to SHARED_MEMORY_TOP_K of them. mem0 counts
# retrievals per call, so the wider window costs nothing extra.
RECALL_WINDOW = 100

_SYSTEM_SCOPE = {"agent_id": SYSTEM_MEMORY_AGENT_ID}

# A memory is a durable pattern. Text pinned to a point in time ("as of late
# November 2026", "on November 23") is nearly always a check result, which
# belongs in execution history; stored, it piles up and crowds out real
# patterns. A calendar phrase that recurs ("late June every year") is a timing
# pattern and is kept.
_MONTH = r"(?:January|February|March|April|May|June|July|August|September|October|November|December)"
# A year inside an identifier ("CVE-2025-59528", "v2026.3") is not a date; one in
# "mid-2026", "2026-2027" or "2026-12-02" is.
_POINT_IN_TIME = re.compile(
    r"(?<![\w.])(?<!(?-i:[A-Z]{2})-)(?:19|20)\d\d(?!\w|\.\d|-\d{3})|\bas of\b",
    re.IGNORECASE,
)
_CALENDAR_DATE = re.compile(
    rf"\b(?:early|mid|late|end of)[- ]{_MONTH}\b|\b{_MONTH} \d{{1,2}}\b|\bsince {_MONTH}\b",
    re.IGNORECASE,
)
_RECURRING = re.compile(
    r"\b(?:every|each|annual(?:ly)?|yearly|usually|typically)\b", re.IGNORECASE
)


def _dated_phrase(text: str) -> str | None:
    """The phrase that pins text to a point in time, if any."""
    if found := _POINT_IN_TIME.search(text):
        return found.group()
    if (found := _CALENDAR_DATE.search(text)) and not _RECURRING.search(text):
        return found.group()
    return None


def _is_dated_status(text: str) -> bool:
    return _dated_phrase(text) is not None


# A new memory repeats a recalled one when most of its content words are already
# in it. Plain word overlap with a naive plural strip: cheap, deterministic, and
# the agent can still store a real addition with adds_new_detail=True.
REPEAT_OVERLAP = 0.6
_FILLER_WORDS = frozenset(
    "the and for with that this from are was were has have had its their they them "
    "than then into about over via can will may more most which when where what how "
    "not but all any each other these those also such user notes note reports report "
    "observes states says agent learned provides provide often typically usually".split()
)


def _content_words(text: str) -> set[str]:
    words = re.findall(r"[a-z0-9][a-z0-9.\-]*[a-z0-9]", text.lower())
    return {w.removesuffix("s") for w in words if len(w) > 2 and w not in _FILLER_WORDS}


def _repeated_memory(text: str, recalled: list[str]) -> str | None:
    """The recalled memory that already says most of text, if any."""
    new = _content_words(text)
    if not new:
        return None
    best = max(recalled, key=lambda old: len(new & _content_words(old)), default=None)
    if (
        best is not None
        and len(new & _content_words(best)) / len(new) >= REPEAT_OVERLAP
    ):
        return best
    return None


DATED_MEMORY_ERROR = ToolError(
    error="Not stored: memories are durable source, search or timing patterns, not dated "
    "status. Drop the date and the current state and store the pattern, or skip it; "
    "check results already live in execution history."
)


def _memory_search_scope(deps: MonitoringDeps) -> tuple[dict, int]:
    """mem0 filters and top_k for a memory search in this run's scope."""
    if deps.scope == "system":
        return _SYSTEM_SCOPE, MEMORY_TOP_K
    watch = {"AND": [{"user_id": deps.user_id}, {"app_id": deps.task_id}]}
    if shared_memory_recall():
        return {"OR": [watch, _SYSTEM_SCOPE]}, RECALL_WINDOW
    return watch, MEMORY_TOP_K


def _is_shared(hit: dict) -> bool:
    return hit.get("agent_id") == SYSTEM_MEMORY_AGENT_ID


def _keep_watch_hits(hits: list[dict]) -> list[dict]:
    """Up to MEMORY_TOP_K own and SHARED_MEMORY_TOP_K shared hits, in rank order."""
    caps = {False: MEMORY_TOP_K, True: SHARED_MEMORY_TOP_K}
    kept = []
    for hit in hits:
        if caps[_is_shared(hit)] > 0:
            caps[_is_shared(hit)] -= 1
            kept.append(hit)
    return kept


def _memory_add_scope(deps: MonitoringDeps) -> tuple[str, dict]:
    """Message role and mem0 entity ids for a memory written in this run's scope.

    mem0 attributes inferred facts by speaker, so shared memories are written
    as the assistant to land on agent_id rather than a user.
    """
    if deps.scope == "system":
        return "assistant", {
            "agent_id": SYSTEM_MEMORY_AGENT_ID,
            "app_id": SYSTEM_MEMORY_APP_ID,
        }
    return "user", {"user_id": deps.user_id, "app_id": deps.task_id}


_TOOL_INPUT_KEYS: dict[str, str] = {
    "perplexity_search": "query",
    "parallel_search": "query",
    "twitter_search": "query",
    "fetch_url": "url",
    "search_memories": "query",
    "add_memory": "text",
    # MCP tools — Notion
    "NOTION_SEARCH_NOTION_PAGE": "query",
    "NOTION_FETCH_DATA": "pageId",
    # MCP tools — Linear
    "LINEAR_GET_ALL_LINEAR_TEAMS": "",
    "LINEAR_GET_CYCLES_BY_TEAM_ID": "teamId",
    "LINEAR_GET_CURRENT_USER": "",
    # MCP tools — GitHub
    "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS": "query",
    "GITHUB_LIST_REPOSITORY_ISSUES": "owner",
    "GITHUB_GET_A_PULL_REQUEST": "pullNumber",
}

_MCP_TOOL_PREFIX_TO_SLUG: dict[str, str] = {
    "NOTION_": "notion",
    "LINEAR_": "linear",
    "GITHUB_": "github",
}


def _connector_slug_from_tool(tool: str) -> str | None:
    for prefix, slug in _MCP_TOOL_PREFIX_TO_SLUG.items():
        if tool.startswith(prefix):
            return slug
    return None


async def _is_safe_url(url: str) -> bool:
    """Check that a URL doesn't resolve to internal/private network resources."""
    parsed = urlparse(url)
    hostname = parsed.hostname
    if not hostname or parsed.scheme not in ("http", "https"):
        return False

    try:
        loop = asyncio.get_running_loop()
        addrinfo = await loop.getaddrinfo(hostname, None, family=socket.AF_UNSPEC)
        return all(ip_address(addr[4][0]).is_global for addr in addrinfo)
    except (socket.gaierror, ValueError):
        return False


async def _fetch_and_extract(url: str) -> FetchResult:
    """Fetch a URL using Lightpanda headless browser and return content as markdown."""
    if not await _is_safe_url(url):
        return FetchResult(url=url, error="URL blocked: private or internal address")

    proc = await asyncio.create_subprocess_exec(
        "lightpanda",
        "fetch",
        "--dump",
        "markdown",
        "--strip_mode",
        "js,css",
        "--http_timeout",
        str(int(FETCH_TIMEOUT * 1000)),
        url,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(
            proc.communicate(), timeout=FETCH_TIMEOUT + 5
        )
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return FetchResult(url=url, error="Fetch timed out")

    if proc.returncode != 0:
        error_msg = (
            stderr.decode().strip() if stderr else f"Exit code {proc.returncode}"
        )
        return FetchResult(url=url, error=error_msg)

    content = stdout.decode()
    content = "\n".join(line for line in content.splitlines() if line.strip())

    full_length = len(content)
    truncated = full_length > FETCH_MAX_CHARS

    return FetchResult(
        url=url,
        content=content[:FETCH_MAX_CHARS],
        content_length=full_length,
        truncated=truncated,
    )


def _record(
    ctx: RunContext[MonitoringDeps],
    tool: str,
    url: str,
    heading: str | None,
    body: str | None,
    *metadata: str,
) -> None:
    """Keep a web result the tool returned, for the budget salvage.

    A result with no body is not evidence of anything and is not kept; metadata
    such as dates is attached only to a result that has a body.
    """
    if not url or not body or not body.strip():
        return
    lines = [heading or "", *metadata, body.strip()]
    text = "\n".join(line for line in lines if line).strip()
    ctx.deps.evidence.append(Evidence(tool=tool, url=url, text=text))


SEARCH_BUDGET_SPENT = (
    "No searches left in this run's budget. Decide from the results you already "
    "have, or use fetch_url on a page you already found."
)
SEARCH_BUDGET_BUSY = (
    "The rest of this run's search budget is held by your searches still running. "
    "If one of them fails, its slot comes back: then send this same search again if "
    "you still need it."
)


# What reading a provider answer of the wrong shape raises (e.g. [] where an
# object was expected, or null where a dict was).
UNEXPECTED_SHAPE = (AttributeError, KeyError, TypeError, ValueError)


def _unexpected_response(provider: str) -> ToolError:
    return ToolError(
        error=f"{provider} returned an answer webwhen could not read. Try another tool."
    )


class _SearchSlot:
    """One web search against the run's budget.

    The rule: a slot is spent only when the search returns results to the model.
    Entering reserves a slot (or refuses, when none is free); a provider error,
    an unreadable answer or any exception gives it back. While a slot is held it
    counts as in flight, so a refusal can say whether the budget is truly spent.
    """

    def __init__(self, ctx: RunContext[MonitoringDeps]):
        self.deps = ctx.deps
        self.refusal: ToolError | None = None
        self._held = False

    async def __aenter__(self) -> "_SearchSlot":
        deps = self.deps
        if deps.search_budget is not None and deps.searches >= deps.search_budget:
            busy = deps.searches_in_flight > 0
            self.refusal = ToolError(
                error=SEARCH_BUDGET_BUSY if busy else SEARCH_BUDGET_SPENT
            )
        else:
            deps.searches += 1
            deps.searches_in_flight += 1
            self._held = True
        return self

    def refund(self) -> None:
        """The search returned nothing to the model: give its slot back."""
        if self._held:
            self.deps.searches -= 1
            self.deps.searches_in_flight -= 1
            self._held = False

    async def __aexit__(self, exc_type, exc, tb) -> None:
        if exc_type is not None:
            self.refund()
        elif self._held:
            self.deps.searches_in_flight -= 1
            self._held = False


def _perplexity_results(
    ctx: RunContext[MonitoringDeps], response: Any
) -> list[PerplexitySearchResult]:
    results = [
        PerplexitySearchResult(
            title=r.title,
            url=r.url,
            snippet=r.snippet,
            date=r.date,
            last_updated=r.last_updated,
        )
        for r in response.results
    ]
    for r in results:
        _record(
            ctx,
            "perplexity_search",
            r.url,
            r.title,
            r.snippet,
            *([f"Published: {r.date}"] if r.date else []),
            *([f"Updated: {r.last_updated}"] if r.last_updated else []),
        )
    return results


def _parallel_results(
    ctx: RunContext[MonitoringDeps], result: Any
) -> list[ParallelSearchResult]:
    results = [
        ParallelSearchResult(
            title=r.title or r.url,
            url=r.url,
            excerpts=r.excerpts[:PARALLEL_SEARCH_MAX_EXCERPTS] if r.excerpts else [],
        )
        for r in (result.results or [])
    ]
    for r in results:
        _record(ctx, "parallel_search", r.url, r.title, "\n".join(r.excerpts))
    return results


def _twitter_results(
    ctx: RunContext[MonitoringDeps], tweets: list
) -> list[TwitterSearchResult]:
    results = [
        TwitterSearchResult(
            text=t.get("text", ""),
            author=t.get("author", {}).get("userName", ""),
            url=t.get("url", ""),
            likes=t.get("likeCount", 0),
            retweets=t.get("retweetCount", 0),
            created_at=t.get("createdAt", ""),
        )
        for t in tweets[:TWITTER_SEARCH_MAX_RESULTS]
    ]
    for r in results:
        _record(ctx, "twitter_search", r.url, f"@{r.author} {r.created_at}", r.text)
    return results


def register_tools(agent: Agent[MonitoringDeps, Any]) -> None:
    """Attach monitoring tools (search_memories, add_memory, perplexity_search, parallel_search, fetch_url) to an agent."""

    @agent.tool
    async def search_memories(
        ctx: RunContext[MonitoringDeps], query: str
    ) -> str | ToolError:
        """Search memories from earlier runs: source insights, timing patterns and domain knowledge."""
        if (clients := _get_clients(ctx)) is None:
            return _NO_CLIENTS
        filters, top_k = _memory_search_scope(ctx.deps)
        try:
            results = await clients.mem0.search(query, filters=filters, top_k=top_k)
        except Mem0Error as e:
            return _provider_error("Memory search", e, MEMORY_FALLBACK_HINT)
        hits = results.get("results", []) if isinstance(results, dict) else results
        if ctx.deps.scope == "watch":
            hits = _keep_watch_hits(hits)
        memories = [
            {k: hit.get(k) for k in MEMORY_FIELDS}
            | ({"shared": True} if _is_shared(hit) else {})
            for hit in hits
        ]
        ctx.deps.recalled.extend(
            str(hit["memory"]) for hit in hits if hit.get("memory")
        )
        return json.dumps(memories, default=str)

    @agent.tool
    async def add_memory(
        ctx: RunContext[MonitoringDeps], text: str, adds_new_detail: bool = False
    ) -> str | ToolError:
        """Store a durable pattern that will help future runs: a new source, search tactic or timing pattern. Never a status or check result; dated text is refused.

        Args:
            text: The pattern to store.
            adds_new_detail: Set only after a repeat refusal, when the text adds a source, tactic or timing the recalled memory lacks.
        """
        if (clients := _get_clients(ctx)) is None:
            return _NO_CLIENTS
        if _is_dated_status(text):
            return DATED_MEMORY_ERROR
        if not adds_new_detail and (known := _repeated_memory(text, ctx.deps.recalled)):
            return ToolError(
                error=f"Not stored: already in memory as {known!r}. Skip it, or call "
                "again with adds_new_detail=True if it adds a source, tactic or timing."
            )
        if shadow_mode():
            # Report success so a shadow run behaves like production without writing.
            return json.dumps(SHADOW_MEMORY_ADD_RESULT)
        role, entity = _memory_add_scope(ctx.deps)
        try:
            result = await clients.mem0.add([{"role": role, "content": text}], **entity)
        except Mem0Error as e:
            return _provider_error("Memory storage", e, MEMORY_FALLBACK_HINT)
        return json.dumps(result, default=str)

    @agent.tool(include_return_schema=True)
    async def perplexity_search(
        ctx: RunContext[MonitoringDeps], query: str
    ) -> list[PerplexitySearchResult] | ToolError:
        """Search the web using Perplexity for current information. Include the current year in queries for time-sensitive topics."""
        if (clients := _get_clients(ctx)) is None:
            return _NO_CLIENTS_ERROR
        async with _SearchSlot(ctx) as slot:
            if slot.refusal:
                return slot.refusal
            try:
                response = await clients.perplexity.search.create(query=query)
            except (perplexity.APIError, ValueError) as e:
                slot.refund()
                return _provider_error("Perplexity search", e)
            try:
                return _perplexity_results(ctx, response)
            except UNEXPECTED_SHAPE:
                slot.refund()
                return _unexpected_response("Perplexity")

    @agent.tool(include_return_schema=True)
    async def parallel_search(
        ctx: RunContext[MonitoringDeps], query: str
    ) -> list[ParallelSearchResult] | ToolError:
        """Search the web using Parallel for current information. Returns structured results with URLs, titles, and content excerpts. Often finds different authoritative sources than Perplexity."""
        if (clients := _get_clients(ctx)) is None:
            return _NO_CLIENTS_ERROR
        async with _SearchSlot(ctx) as slot:
            if slot.refusal:
                return slot.refusal
            try:
                result = await clients.parallel.beta.search(
                    objective=query,
                    search_queries=[query],
                    max_results=PARALLEL_SEARCH_MAX_RESULTS,
                    max_chars_per_result=PARALLEL_SEARCH_MAX_CHARS,
                    betas=PARALLEL_SEARCH_BETAS,
                )
            except (parallel.APIError, ValueError) as e:
                slot.refund()
                return _provider_error("Parallel search", e)
            try:
                return _parallel_results(ctx, result)
            except UNEXPECTED_SHAPE:
                slot.refund()
                return _unexpected_response("Parallel")

    @agent.tool(include_return_schema=True)
    async def twitter_search(
        ctx: RunContext[MonitoringDeps], query: str
    ) -> list[TwitterSearchResult] | ToolError:
        """Search Twitter/X for recent tweets. Best for real-time public reactions, social sentiment, and announcements posted on Twitter. Uses Twitter's advanced search syntax (e.g. 'from:user', 'min_faves:10')."""
        if (clients := _get_clients(ctx)) is None:
            return _NO_CLIENTS_ERROR
        if clients.twitter is None:
            return ToolError(
                error=f"Twitter search is unavailable (not configured). {SEARCH_FALLBACK_HINT}"
            )
        async with _SearchSlot(ctx) as slot:
            if slot.refusal:
                return slot.refusal
            try:
                resp = await clients.twitter.get(
                    "/twitter/tweet/advanced_search",
                    params={"query": query, "queryType": "Latest"},
                )
                resp.raise_for_status()
                body = resp.json()
            except httpx.HTTPError as e:
                slot.refund()
                return _provider_error("Twitter search", e)
            except json.JSONDecodeError:
                slot.refund()
                return ToolError(error="Failed to decode response from Twitter API")
            if not isinstance(body, dict) or not isinstance(
                tweets := body.get("tweets"), list
            ):
                slot.refund()
                return _unexpected_response("Twitter")
            try:
                return _twitter_results(ctx, tweets)
            except UNEXPECTED_SHAPE:
                slot.refund()
                return _unexpected_response("Twitter")

    @agent.tool(include_return_schema=True)
    async def fetch_url(ctx: RunContext[MonitoringDeps], url: str) -> FetchResult:
        """Fetch a URL directly and extract its content as markdown. Uses a headless browser, so JS-rendered pages work. Useful when search snippets are stale or you need to check the source."""
        try:
            result = await _fetch_and_extract(url)
        except Exception as e:
            return FetchResult(url=url, error=str(e))
        if result.content and not result.error:
            _record(ctx, "fetch_url", result.url, None, result.content)
        return result


def extract_activity(messages: list) -> list[ActivityStep]:
    """Extract tool call activity from Pydantic AI message history."""
    steps: list[ActivityStep] = []
    for msg in messages:
        if not isinstance(msg, ModelResponse):
            continue
        for part in msg.parts:
            if not isinstance(part, ToolCallPart):
                continue
            tool = part.tool_name
            args = part.args if isinstance(part.args, dict) else {}
            key = _TOOL_INPUT_KEYS.get(tool, "")
            input_val = args.get(key, "") if key else ""
            steps.append(
                ActivityStep(
                    tool=tool,
                    detail=input_val,
                    connector_slug=_connector_slug_from_tool(tool),
                )
            )
    return steps

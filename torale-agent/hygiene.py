"""Weekly memory hygiene for watch memories in mem0. No model calls.

The backend sends the roster of watches whose memories stay (active, paused, and
completed in the last 30 days). Planning lists mem0 and picks removals in this order:

1. gone: every memory of a prod user's app (watch) that is not in the roster; staging
   shares this mem0 project, and its users are not prod users, so it is left alone
2. dated: dated status that slipped past add_memory's guard (stored after it went live;
   older dated memories were reviewed in the December 2026 cleanup and kept on purpose)
3. repeat: a near-repeat of an older kept memory that names no new source
4. cap: over MEMORY_CAP per watch, sourceless memories first, oldest first

Applying deletes exactly the ids the backend stored from the plan.
"""

import asyncio
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, TypeVar

import httpx
from mem0 import AsyncMemoryClient
from mem0.exceptions import NetworkError, RateLimitError

from models import SYSTEM_MEMORY_APP_ID
from tools import _is_dated_status, _repeated_memory

MEMORY_CAP = 80
# One page per listing: mem0's 100-per-page paging repeats and skips memories.
PAGE_SIZE = 1000
# Refuse to plan when the roster shrank below this share of the last run's.
MIN_ROSTER_SHARE = 0.5
DELETE_BATCH = 500
# A run makes about 90 listing calls; a dropped connection on one should not end it.
LIST_ATTEMPTS = 3
RETRY_DELAY = 2.0
_TRANSIENT = (NetworkError, RateLimitError, httpx.TransportError)

T = TypeVar("T")
# add_memory's dated-status guard (#415) went live here.
DATED_GUARD_SINCE = datetime(2026, 11, 30, 11, 5, tzinfo=UTC)

_DOMAIN = re.compile(r"\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b", re.IGNORECASE)
_PROPER = re.compile(r"\b[A-Z][A-Za-z0-9&'-]+")
# Capitalised words that start memories without naming a source.
_NOT_SOURCES = frozenset(
    "user agent the a an this these that for in on at as when after before major official "
    "new most many some search searching tracking checking monitoring".split()
)


class RosterError(ValueError):
    """The roster looks wrong, so planning would remove memories of live watches."""


def _sources(text: str) -> set[str]:
    """Domains and proper names in text: what makes a memory point at a source."""
    names = {s.lower() for s in _DOMAIN.findall(text) + _PROPER.findall(text)}
    return names - _NOT_SOURCES


@dataclass
class Plan:
    removals: list[dict[str, Any]] = field(default_factory=list)

    def remove(self, memory: dict[str, Any], rule: str) -> None:
        self.removals.append(memory | {"rule": rule})

    @property
    def counts(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for memory in self.removals:
            counts[memory["rule"]] = counts.get(memory["rule"], 0) + 1
        return counts


def _created(memory: dict[str, Any]) -> datetime:
    """mem0's created_at as an aware datetime; it reports US Pacific offsets."""
    return datetime.fromisoformat(memory["created_at"])


def plan_watch(memories: list[dict[str, Any]], plan: Plan) -> int:
    """Add one watch's removals to plan by rules dated, repeat and cap; return how many stay."""
    kept: list[dict[str, Any]] = []
    for memory in sorted(memories, key=_created):
        text = memory.get("memory") or ""
        if _created(memory) >= DATED_GUARD_SINCE and _is_dated_status(text):
            plan.remove(memory, "dated")
            continue
        older = [m["memory"] for m in kept]
        if (known := _repeated_memory(text, older)) and not _sources(text) - _sources(
            known
        ):
            plan.remove(memory, "repeat")
            continue
        kept.append(memory)
    excess = len(kept) - MEMORY_CAP
    if excess > 0:
        # Sourceless first, then oldest; sorted() is stable, so age order holds within each.
        for memory in sorted(kept, key=lambda m: bool(_sources(m["memory"])))[:excess]:
            plan.remove(memory, "cap")
    return min(len(kept), MEMORY_CAP)


async def _retrying(call: Callable[[], Awaitable[T]]) -> T:
    """Run a read-only mem0 call, retrying transient network failures."""
    for attempt in range(1, LIST_ATTEMPTS + 1):
        try:
            return await call()
        except _TRANSIENT:
            if attempt == LIST_ATTEMPTS:
                raise
            await asyncio.sleep(RETRY_DELAY * attempt)
    raise AssertionError("unreachable")


async def _app_ids(mem0: AsyncMemoryClient) -> set[str]:
    """Every app entity in mem0. The entities endpoint pages at 100 whatever is asked."""
    apps: set[str] = set()
    page = 1
    while True:
        body = await _retrying(lambda page=page: _entities_page(mem0, page))
        apps |= {e["name"] for e in body.get("results", []) if e.get("type") == "app"}
        if not body.get("next"):
            return apps
        page += 1


async def _entities_page(mem0: AsyncMemoryClient, page: int) -> dict[str, Any]:
    response = await mem0.async_client.get(
        "/v1/entities/", params={"page": page, "page_size": 100}
    )
    response.raise_for_status()
    return response.json()


async def _list(mem0: AsyncMemoryClient, filters: dict) -> list[dict[str, Any]]:
    response = await _retrying(
        lambda: mem0.get_all(filters=filters, page=1, page_size=PAGE_SIZE)
    )
    if response.get("next"):
        raise RuntimeError(
            f"More than {PAGE_SIZE} memories for {filters}; raise PAGE_SIZE"
        )
    return response.get("results", [])


async def plan_hygiene(
    mem0: AsyncMemoryClient,
    roster: list[dict[str, str]],
    previous_roster_size: int,
    user_ids: list[str],
) -> dict[str, Any]:
    """List mem0 and return the removals with their full records, plus counts.

    roster: the watches whose memories stay. user_ids: every prod user, so memories
    of other environments' users are never treated as gone.
    """
    if not roster or len(roster) < previous_roster_size * MIN_ROSTER_SHARE:
        raise RosterError(
            f"Roster of {len(roster)} watches against {previous_roster_size} last run; "
            "refusing to plan removals"
        )
    plan = Plan()
    live = {w["task_id"] for w in roster}
    users = set(user_ids)
    for app in sorted(await _app_ids(mem0) - live - {SYSTEM_MEMORY_APP_ID}):
        for memory in await _list(mem0, {"app_id": app}):
            if memory.get("user_id") in users:
                plan.remove(memory, "gone")
    gone = len(plan.removals)
    kept, listed = 0, 0
    for watch in roster:
        filters = {"AND": [{"user_id": watch["user_id"]}, {"app_id": watch["task_id"]}]}
        memories = await _list(mem0, filters)
        listed += len(memories)
        kept += plan_watch(memories, plan)
    # Staging shares prod's mem0 project; a foreign or broken roster sees most
    # memories as belonging to deleted watches.
    if gone > listed:
        raise RosterError(
            f"{gone} memories of unknown watches against {listed} of roster watches; "
            "refusing to plan removals"
        )
    return {
        "roster_size": len(roster),
        "kept": kept,
        "counts": plan.counts,
        "removals": plan.removals,
    }


async def apply_hygiene(
    mem0: AsyncMemoryClient, memory_ids: list[str]
) -> dict[str, Any]:
    """Delete exactly the given memory ids."""
    ids = list(dict.fromkeys(memory_ids))
    for start in range(0, len(ids), DELETE_BATCH):
        batch = ids[start : start + DELETE_BATCH]
        await mem0.batch_delete([{"memory_id": memory_id} for memory_id in batch])
    return {"deleted": len(ids)}

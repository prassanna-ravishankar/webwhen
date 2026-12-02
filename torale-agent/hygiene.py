"""Weekly memory hygiene for watch memories in mem0.

The backend sends the roster of watches whose memories stay (active, paused, and
completed in the last 30 days). Planning lists mem0 and picks removals in this order:

1. gone: every memory of a prod user's app (watch) that is not in the roster; staging
   shares this mem0 project, and its users are not prod users, so it is left alone
2. dated: dated status that slipped past add_memory's guard (stored after it went live;
   older dated memories were reviewed in the December 2026 cleanup and kept on purpose)
3. repeat: a near-repeat of an older kept memory that names no new source
4. cap: over MEMORY_CAP per watch, sourceless memories first, oldest first
5. consolidate (when asked): instead of capping, the over-cap memories plus
   MAX_SUMMARIES more are rewritten by one model call into at most MAX_SUMMARIES
   summaries; a watch whose call fails or whose summaries fail check_summaries
   falls back to cap

Applying deletes exactly the ids the backend stored from the plan. Consolidations
add their summaries first and delete the originals only once every summary of
that watch is stored.
"""

import asyncio
import hashlib
import logging
import re
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, TypeVar

import httpx
from mem0 import AsyncMemoryClient
from mem0.exceptions import MemoryError as Mem0Error
from mem0.exceptions import NetworkError, RateLimitError

from models import SYSTEM_MEMORY_APP_ID, Summary
from tools import _content_words, _dated_phrase, _is_dated_status, _repeated_memory

MEMORY_CAP = 80
# One page per listing: mem0's 100-per-page paging repeats and skips memories.
PAGE_SIZE = 1000
# Refuse to plan when the roster shrank below this share of the last run's.
MIN_ROSTER_SHARE = 0.5
DELETE_BATCH = 500
# A run makes about 90 listing calls; a dropped connection on one should not end it.
LIST_ATTEMPTS = 3
RETRY_DELAY = 2.0
# Consolidation: summaries per watch, their length, and how long an add may queue.
MAX_SUMMARIES = 8
SUMMARY_MAX_CHARS = 800
# An instruction note is carried by a summary that claims it and keeps this share of its words.
CARRIED_SHARE = 0.3
EVENT_POLLS = 30
EVENT_POLL_DELAY = 2.0
_TRANSIENT = (NetworkError, RateLimitError, httpx.TransportError)

T = TypeVar("T")
logger = logging.getLogger(__name__)
# add_memory's dated-status guard (#415) went live here.
DATED_GUARD_SINCE = datetime(2026, 11, 30, 11, 5, tzinfo=UTC)

_DOMAIN = re.compile(r"\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b", re.IGNORECASE)
# Dotted parts stay in one token, so model ids ("GPT-5.6", "Qwen2.5-VL-3B") and
# domains are never split into fragments.
_PROPER = re.compile(r"\b[A-Z][A-Za-z0-9&'-]+(?:\.[A-Za-z0-9&'-]+)*")
_MONTHS = frozenset(
    "january february march april may june july august september october november "
    "december".split()
)
_WORD = re.compile(r"[A-Za-z0-9&'-]+(?:\.[A-Za-z0-9&'-]+)*")
# Hyphens that look like "-" but split words: non-breaking and Unicode hyphen.
_HYPHENS = str.maketrans({"\u2010": "-", "\u2011": "-"})
_SENTENCE_START = re.compile(r"(?<=[.!?;:])\s+")
# Capitalised words that start memories without naming a source.
_NOT_SOURCES = frozenset(
    "user agent the a an this these that for in on at as when after before major official "
    "new most many some search searching tracking checking monitoring".split()
)
_INSTRUCTION = re.compile(
    r"^(?:the )?user (?:recommends|states|wants|plans|intends|advises|suggests|"
    r"prefers|expects|asks|requests|follows|indicates|instructs|specifies|considers|"
    r"will)\b",
    re.IGNORECASE,
)
_STEERING = re.compile(
    r"\b(?:daily|weekly|hourly|monthly|cadence|frequen\w*|schedul\w*|notif\w*|"
    r"alert\w*|ahead|same day|next day|after-hours|weekends?|weekdays?|browse|stale|"
    r"prefer\w*|announc\w*|timing|time ?zone|typically|usually|quarterly|week of|"
    r"(?:requires?|needs?|warrants?)(?: \w+)? (?:monitoring|attention|tracking|checks?))\b",
    re.IGNORECASE,
)
# Where to look: a directive to search or check, or a note on what a source covers.
_SOURCE_USE = re.compile(
    r"^(?:search\w*|check\w*|use|monitor\w*|track\w*|follow\w*|watch\w*|alert\w*|"
    r"browse|query|look)\b|"
    r"\b(?:provides?|publish\w*|covers?|posts?|breaks?|lists?|carries|feeds?|"
    r"aggregat\w*|site:|sources?|outlets?|to (?:monitor|watch|check|follow))\b|"
    # A directive anywhere that names what to look at: "check Reuters".
    r"\b(?:check|search|use|monitor|track|follow|watch)\s+(?-i:[A-Z])",
    re.IGNORECASE,
)
# Where a dated note names its sources: the list after these words, or the list
# before "are/is ... sources".
_AFTER_SOURCE = re.compile(
    r"\b(?:from|via|by|using|such as|like|include|includes|including|sources?:|"
    r"check\w*|search\w*|use|monitor\w*|track\w*|follow\w*|watch\w*)\s+"
    r"((?:[^.;:()]|\.(?=\w))+)",
    re.IGNORECASE,
)
_BEFORE_SOURCE = re.compile(
    r"(?:^|[.;]\s*)((?:[^.;]|\.(?=\w))+)\s+(?:(?:\w+\s+){1,3}(?:sources?|outlets?)|"
    r"(?:publish\w*|provides?|covers?|posts?|breaks?|lists?|carries|reports?)\b)",
    re.IGNORECASE,
)
# Acronyms that name a kind of flaw or technology, never a source.
_TECHNICAL_ACRONYMS = frozenset(
    "cvss cve rce api mcp ai llm llms sql xss csrf ssrf oauth sdk cli ide ui url".split()
)
# Capitalised words a summary may start a sentence with without naming anything.
_PLAIN_CAPITALS = _NOT_SOURCES | frozenset(
    "monitor monitoring track search check use follow watch skip expect focus treat "
    "ignore notify alert look run prioritize prioritise avoid do only if when during "
    "keep send stay rely prefer it its they there news new no not key primary main ai "
    "both either neither several many all".split()
)


class RosterError(ValueError):
    """The roster looks wrong, so planning would remove memories of live watches."""


class ConsolidationError(ValueError):
    """Summaries are missing, invalid or not stored; the watch's memories stay as they are."""


# Rewrites over-cap notes into summaries, given the notes that stay.
Consolidator = Callable[[list[str], list[str]], Awaitable[list[Summary]]]


def _sources(text: str) -> set[str]:
    """Domains and proper names in text: what makes a memory point at a source."""
    names = {s.lower() for s in _DOMAIN.findall(text) + _PROPER.findall(text)}
    return names - _NOT_SOURCES


def _domains(text: str) -> set[str]:
    return {d.lower().removeprefix("www.") for d in _DOMAIN.findall(text)}


def _word(token: str) -> str:
    """A token lowercased, possessive dropped: "Bun's" and "bun" are one word."""
    return token.lower().removesuffix("'s").rstrip("'")


def _identifiers(text: str) -> set[str]:
    """Every domain and word in text, normalised, to look names up exactly."""
    return _domains(text) | {_word(w) for w in _WORD.findall(text)}


def is_instruction(note: str) -> bool:
    """A note that steers future runs: what the user wants, or cadence, sources,
    alerting or timing. Everything else is a fact or observation and may go."""
    return bool(
        _INSTRUCTION.search(note)
        or _STEERING.search(note)
        or _SOURCE_USE.search(note)
        or _domains(note)
    )


def _looks_named(token: str, leading: bool) -> bool:
    """Whether token reads as a name or figure. A capitalised word opening a
    sentence ("Conduct", "Pre-earnings") is just a word unless it has an inner
    capital or a digit ("GuruFocus", "CNBC", "FY26")."""
    if any(c.isdigit() for c in token):
        return True
    if leading:
        return any(c.isupper() for c in token[1:])
    return token[0].isupper()


def _grounded(token: str, grounds: set[str]) -> bool:
    """token, or every hyphen part of it, appears in the notes."""
    word = _word(token)
    return word in grounds or all(p in grounds for p in word.split("-") if p)


def _ungrounded(summary: str, grounds: set[str]) -> list[str]:
    """Names, numbers and domains in summary that its notes never mention."""
    words = []
    for sentence in _SENTENCE_START.split(summary):
        for i, token in enumerate(_WORD.findall(sentence)):
            if (
                _looks_named(token, leading=i == 0)
                and not _grounded(token, grounds)
                and _word(token) not in _PLAIN_CAPITALS
            ):
                words.append(token)
    return words + sorted(_domains(summary) - grounds)


def _names(note: str, common: set[str]) -> set[str]:
    """Domains and capitalised names in note; words also written in lowercase in
    the notes ("Future", "Market") are ordinary words, and generic acronyms
    (API, LLM) are never names."""
    plain = common | _PLAIN_CAPITALS | _TECHNICAL_ACRONYMS
    names = {_word(n) for n in _PROPER.findall(note)}
    # "API-only" is ordinary words joined; "GPT-5.6" is not.
    names = {n for n in names if not all(p in plain for p in n.split("-") if p)}
    return _domains(note) | names


def _missing(note: str, summary: str, common: set[str]) -> list[str]:
    """Why summary does not carry note: its names and domains summary lacks, or
    too few of its words. Empty when summary carries it."""
    kept = _identifiers(summary)
    if lost := sorted(n for n in _names(note, common) if not _grounded(n, kept)):
        return lost
    words = _content_words(note)
    if words and len(words & _content_words(summary)) < CARRIED_SHARE * len(words):
        return ["too few of its words"]
    return []


def _common(notes: list[str]) -> set[str]:
    """Words the notes also write in lowercase: ordinary words, not names."""
    return {_word(w) for note in notes for w in _WORD.findall(note) if w[0].islower()}


def _source_names(note: str) -> list[str]:
    """Names note presents as sources: after from/via/by/using/such as/include, or
    as the subject of "are sources" or of publishes/provides/covers/reports. Never
    technical acronyms or ids (CVSS, RCE, CVE-2025-59528)."""
    spans = _AFTER_SOURCE.findall(note) + _BEFORE_SOURCE.findall(note)
    domains = _domains(note)
    return [
        name
        for span in spans
        for name in _PROPER.findall(span)
        if name.lower() not in _TECHNICAL_ACRONYMS
        and not any(c.isdigit() for c in name)
        # "Orchesis" of "Orchesis.ai": the domain is required already.
        and not any(d.startswith(f"{name.lower()}.") for d in domains)
    ]


def steering(notes: list[str]) -> tuple[list[int], list[str]]:
    """What summaries of notes must keep: the numbers of the undated instruction
    notes, carried one by one, and the names and domains of the dated ones.

    A dated instruction note is a fact in its wording, but the sources it names
    (see _source_names) and its domains still steer future runs, so they must
    appear in some summary.
    """
    notes = [n.translate(_HYPHENS) for n in notes]
    common = _common(notes)
    carried, names = [], {}
    for n, note in enumerate(notes, 1):
        if not is_instruction(note):
            continue
        if _dated_phrase(note) is None:
            carried.append(n)
            continue
        for domain in _domains(note):
            names.setdefault(domain, domain)
        for token in _source_names(note):
            if _word(token) in _names(note, common) - _MONTHS:
                names.setdefault(_word(token), token.removesuffix("'s").rstrip("'"))
    return carried, sorted(names.values(), key=str.lower)


def check_summaries(
    summaries: list[Summary], notes: list[str], staying: list[str]
) -> list[str]:
    """Summary texts that may replace notes, or ConsolidationError.

    Summaries name nothing (proper noun, number, domain) the notes do not. Every
    undated instruction note (see steering) is carried by a summary that lists its
    number and keeps its names, domains and enough of its words; the names and
    domains of dated instruction notes appear in some summary. Facts and
    observations may be dropped.
    Summaries repeating a note that stays are dropped; what they carry, it keeps.
    """
    notes = [n.translate(_HYPHENS) for n in notes]
    staying = [n.translate(_HYPHENS) for n in staying]
    if len(summaries) > MAX_SUMMARIES:
        raise ConsolidationError(f"{len(summaries)} summaries, at most {MAX_SUMMARIES}")
    grounds = set().union(*map(_identifiers, notes))
    # "GPT-5" in a note grounds "GPT 5" in a summary.
    grounds |= {part for word in grounds for part in word.split("-") if part}
    common = _common(notes)
    must_carry, names = steering(notes)
    checked: list[str] = []
    absorbed: list[str] = []
    carried: set[int] = set()
    gaps: dict[int, list[str]] = {}

    def carries(summary: Summary, text: str) -> set[int]:
        done = set()
        for n in summary.carries:
            if 0 < n <= len(notes):
                if missing := _missing(notes[n - 1], text, common):
                    gaps[n] = missing
                else:
                    done.add(n)
        return done

    for summary in summaries:
        text = summary.text.strip().translate(_HYPHENS)
        if not text:
            continue
        if len(text) > SUMMARY_MAX_CHARS:
            raise ConsolidationError(
                f"summary over {SUMMARY_MAX_CHARS} characters: split it into two "
                f"summaries ({text[:60]!r})"
            )
        if phrase := _dated_phrase(text):
            raise ConsolidationError(
                f"dated summary: remove {phrase!r} and the point-in-time detail around "
                f"it from {text[:80]!r}"
            )
        if added := _ungrounded(text, grounds):
            raise ConsolidationError(f"summary names what no note does: {added}")
        known = _repeated_memory(text, staying)
        if known and not _sources(text) - _sources(known):
            # Dropped: what it claims to carry counts only if the staying note says it.
            carried |= carries(summary, known)
            absorbed.append(known)
            continue
        carried |= carries(summary, text)
        checked.append(text)
    if not checked:
        raise ConsolidationError("no summaries left")
    lost = [n for n in must_carry if n not in carried]
    if lost:
        why = "; ".join(f"note {n} needs {gaps[n]}" for n in lost if n in gaps)
        raise ConsolidationError(
            f"instruction notes not carried: {lost}" + (f" ({why})" if why else "")
        )
    written = set().union(*map(_identifiers, checked + absorbed))
    if missing := [name for name in names if not _grounded(name, written)]:
        raise ConsolidationError(
            f"names from dated notes missing from every summary: {missing}"
        )
    return checked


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
    kept = screen_watch(memories, plan)
    for memory in over_cap(kept):
        plan.remove(memory, "cap")
    return min(len(kept), MEMORY_CAP)


def screen_watch(memories: list[dict[str, Any]], plan: Plan) -> list[dict[str, Any]]:
    """Add one watch's dated and repeat removals to plan; return the rest, oldest first."""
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
    return kept


def over_cap(kept: list[dict[str, Any]], spare: int = 0) -> list[dict[str, Any]]:
    """The memories over MEMORY_CAP, plus spare more when there are any."""
    excess = len(kept) - MEMORY_CAP
    if excess <= 0:
        return []
    # Sourceless first, then oldest; sorted() is stable, so age order holds within each.
    return sorted(kept, key=lambda m: bool(_sources(m["memory"])))[: excess + spare]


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


def _fingerprint(memories: list[dict[str, Any]]) -> str:
    """Identifies a watch's notes (picked and staying) by id and text, to tell
    whether it changed since a failure."""
    notes = "\n".join(sorted(f"{m['id']}\t{m.get('memory', '')}" for m in memories))
    return hashlib.sha256(notes.encode()).hexdigest()[:16]


async def plan_hygiene(
    mem0: AsyncMemoryClient,
    roster: list[dict[str, str]],
    previous_roster_size: int,
    user_ids: list[str],
    consolidator: Consolidator | None = None,
    previous_failures: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """List mem0 and return the removals with their full records, plus counts.

    roster: the watches whose memories stay. user_ids: every prod user, so memories
    of other environments' users are never treated as gone. consolidator: given,
    over-cap watches are consolidated rather than capped where it succeeds.
    previous_failures: last run's consolidate_failed; a watch that failed on the
    same notes is not sent to the model again.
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
    consolidations: list[dict[str, Any]] = []
    failures: list[dict[str, str]] = []
    failed_before = {
        (f.get("app_id"), f.get("notes"))
        for f in previous_failures or []
        if f.get("notes")
    }
    for watch in roster:
        filters = {"AND": [{"user_id": watch["user_id"]}, {"app_id": watch["task_id"]}]}
        memories = await _list(mem0, filters)
        listed += len(memories)
        screened = screen_watch(memories, plan)
        capped = over_cap(screened)
        if capped and consolidator:
            picked = over_cap(screened, MAX_SUMMARIES)
            notes = [m["memory"] for m in picked]
            staying = [m["memory"] for m in screened if m not in picked]
            fingerprint = _fingerprint(screened)
            failure = {"app_id": watch["task_id"], "notes": fingerprint}
            try:
                if (watch["task_id"], fingerprint) in failed_before:
                    raise ConsolidationError("unchanged since its last failure")
                summaries = check_summaries(
                    await consolidator(notes, staying), notes, staying
                )
            except Exception as e:  # Any failure leaves the watch as it is.
                logger.warning("Consolidating %s failed: %s", watch["task_id"], e)
                # Only a refusal is remembered; a provider error is retried next run.
                if not isinstance(e, ConsolidationError):
                    del failure["notes"]
                failures.append(failure | {"reason": str(e)})
            else:
                for memory in picked:
                    plan.remove(memory, "consolidate")
                consolidations.append(
                    {
                        "user_id": watch["user_id"],
                        "app_id": watch["task_id"],
                        "original_ids": [m["id"] for m in picked],
                        "summaries": summaries,
                    }
                )
                kept += len(staying) + len(summaries)
                continue
        for memory in capped:
            plan.remove(memory, "cap")
        kept += len(screened) - len(capped)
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
        "consolidations": consolidations,
        "consolidate_failed": failures,
    }


async def _delete(mem0: AsyncMemoryClient, memory_ids: list[str]) -> int:
    ids = list(dict.fromkeys(memory_ids))
    for start in range(0, len(ids), DELETE_BATCH):
        batch = ids[start : start + DELETE_BATCH]
        await mem0.batch_delete([{"memory_id": memory_id} for memory_id in batch])
    return len(ids)


async def _event_status(mem0: AsyncMemoryClient, event_id: str) -> str:
    response = await mem0.async_client.get(f"/v1/event/{event_id}/")
    response.raise_for_status()
    return response.json().get("status", "")


async def _stored(mem0: AsyncMemoryClient, add_response: Mapping[str, Any]) -> None:
    """Wait for a queued mem0 add to finish; ConsolidationError if it failed.

    An add answered at once (no event) needs no wait; the caller counts what is stored.
    """
    if not (event_id := add_response.get("event_id")):
        return
    status = ""
    for _ in range(EVENT_POLLS):
        status = await _retrying(lambda: _event_status(mem0, event_id))
        if status == "SUCCEEDED":
            return
        if status == "FAILED":
            raise ConsolidationError(f"add event {event_id} failed")
        await asyncio.sleep(EVENT_POLL_DELAY)
    raise ConsolidationError(f"add event {event_id} still {status}")


async def _consolidate_watch(
    mem0: AsyncMemoryClient, consolidation: Mapping[str, Any], run_id: int
) -> int:
    """Add one watch's summaries, then delete its originals; return how many went.

    The summaries carry consolidated_in_run, which is how they are counted after
    adding and found again to undo a partial add.
    """
    user_id, app_id = consolidation["user_id"], consolidation["app_id"]
    summaries = list(consolidation["summaries"])
    filters = {"AND": [{"user_id": user_id}, {"app_id": app_id}]}

    async def added() -> list[str]:
        return [
            m["id"]
            for m in await _list(mem0, filters)
            if (m.get("metadata") or {}).get("consolidated_in_run") == str(run_id)
        ]

    originals = list(consolidation["original_ids"])
    present = {m["id"] for m in await _list(mem0, filters)}
    # A repeated apply never adds twice. Once every summary is stored, it finishes
    # deleting whichever originals are still there; a partial add is left alone.
    if existing := await added():
        if len(existing) != len(summaries):
            raise ConsolidationError(
                f"run {run_id} stored {len(existing)} of {len(summaries)} summaries"
            )
        return await _delete(mem0, [i for i in originals if i in present])
    # A stale plan (originals deleted since, or a replay of a finished run) adds nothing.
    if missing := [i for i in originals if i not in present]:
        raise ConsolidationError(f"{len(missing)} originals no longer stored")
    try:
        for summary in summaries:
            response = await mem0.add(
                [{"role": "user", "content": summary}],
                user_id=user_id,
                app_id=app_id,
                infer=False,
                metadata={"consolidated_in_run": str(run_id)},
            )
            await _stored(mem0, response)
        if len(stored := await added()) != len(summaries):
            raise ConsolidationError(
                f"{len(stored)} of {len(summaries)} summaries stored"
            )
    except (ConsolidationError, Mem0Error, httpx.HTTPError):
        # Undo what was stored; an add still queued may land later, next to its originals.
        await _delete(mem0, await added())
        raise
    return await _delete(mem0, originals)


async def apply_hygiene(
    mem0: AsyncMemoryClient,
    memory_ids: list[str],
    consolidations: list[dict[str, Any]] | None = None,
    run_id: int | None = None,
) -> dict[str, Any]:
    """Apply consolidations watch by watch, then delete exactly the given memory ids.

    A consolidation that fails leaves its watch as it was; the others go ahead.
    """
    result: dict[str, Any] = {"deleted": 0}
    if consolidations:
        if run_id is None:
            raise ValueError("consolidations need the run id")
        done, failed = 0, []
        for consolidation in consolidations:
            try:
                result["deleted"] += await _consolidate_watch(
                    mem0, consolidation, run_id
                )
                done += 1
            except (ConsolidationError, Mem0Error, httpx.HTTPError) as e:
                logger.warning(
                    "Consolidating %s failed: %s", consolidation["app_id"], e
                )
                failed.append({"app_id": consolidation["app_id"], "reason": str(e)})
        result |= {"consolidated": done, "consolidate_failed": failed}
    result["deleted"] += await _delete(mem0, memory_ids)
    return result

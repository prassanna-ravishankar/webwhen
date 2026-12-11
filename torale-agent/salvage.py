"""Salvage a watch run that reached its token budget.

The web results the run's search and fetch tools returned (kept in
`MonitoringDeps.evidence`) are condensed into one request to a model with no
tools, which must decide from that evidence alone. A "met" verdict is accepted
only when every source it cites is the URL of a result that was in that
request; anything else is recorded as inconclusive and not notified.
"""

import logging
import re
from collections.abc import Sequence
from typing import Literal
from urllib.parse import urlsplit

from pydantic_ai import Agent
from pydantic_ai.usage import UsageLimits

from models import Evidence, MonitoringResponse

logger = logging.getLogger(__name__)

SALVAGE_MARKER = "agent_salvage"
"""Log marker for every salvaged run, so they can be counted."""

SALVAGE_EVIDENCE_CHARS = 60_000
"""Cap on the evidence sent to the salvage request."""

SALVAGE_USAGE_LIMITS = UsageLimits(request_limit=4, total_tokens_limit=120_000)

Outcome = Literal["met", "not_met", "uncited"]

# scheme://authority, then an optional path, query or fragment, in RFC 3986
# characters only. Anything parsers might read differently (backslashes,
# whitespace, control or non-ASCII characters) makes the URL invalid.
_WEB_URL = re.compile(
    r"(https?)://([A-Za-z0-9\-._~%:\[\]]+)([/?#][A-Za-z0-9\-._~%:/?#\[\]@!$&'()*+,;=]*)?",
    re.I,
)
# Links written into the notification text, ended by whitespace or brackets.
_LINK = re.compile(r"https?://[^\s<>()\[\]{}\"'`]+", re.I)
_LINK_TRAILING = ".,;:!?*_"


def _canonical(url: str) -> str | None:
    """The URL with only scheme and host lowercased, or None if it is not a plain web URL.

    Everything after the host is kept byte for byte. URLs with characters
    outside RFC 3986, credentials, an invalid port or no host are rejected.
    """
    match = _WEB_URL.fullmatch(url)
    if match is None:
        return None
    scheme, authority, rest = match.groups()
    try:
        parts = urlsplit(url)
        parts.port  # noqa: B018  (raises ValueError on an invalid port)
    except ValueError:
        return None
    if not parts.hostname or parts.netloc != authority:
        return None
    return f"{scheme.lower()}://{authority.lower()}{rest or ''}"


def evidence_digest(
    evidence: Sequence[Evidence], max_chars: int = SALVAGE_EVIDENCE_CHARS
) -> tuple[str, set[str]]:
    """The evidence as text, oldest first up to the cap, and the URLs it contains.

    A result is sent whole or not at all, so a citable URL always comes with its
    full text and dates. Results that do not fit are skipped.
    """
    blocks: list[str] = []
    citable: set[str] = set()
    used = 0
    for item in evidence:
        url = _canonical(item.url)
        if url is None or not item.text.strip():
            continue
        block = f"[{item.tool}] {url}\n{item.text}"
        if used + len(block) > max_chars:
            continue
        blocks.append(block)
        citable.add(url)
        used += len(block)
    return "\n\n".join(blocks), citable


def _links(text: str) -> list[str]:
    return [link.rstrip(_LINK_TRAILING) for link in _LINK.findall(text)]


def check_salvaged(
    response: MonitoringResponse, citable: set[str]
) -> tuple[MonitoringResponse, Outcome]:
    """Keep only citable sources; accept "met" only when every cited source was citable.

    Links written into the notification count as citations too.
    """
    cited = [_canonical(s) for s in response.sources]
    kept = [s for s in cited if s is not None and s in citable]
    if response.notification is None:
        return response.model_copy(update={"sources": kept}), "not_met"
    linked = [_canonical(link) for link in _links(response.notification)]
    if (
        cited
        and len(kept) == len(cited)
        and all(link is not None and link in citable for link in linked)
    ):
        return response.model_copy(update={"sources": kept}), "met"
    return (
        MonitoringResponse(
            evidence=(
                "Inconclusive: the run reached its token budget and the salvaged "
                "answer did not cite evidence gathered in the run. "
                f"Salvaged reasoning: {response.evidence}"
            ),
            sources=kept,
            confidence=0,
            next_run=None,
            notification=None,
            topic=response.topic,
        ),
        "uncited",
    )


async def salvage(
    agent: Agent[None, MonitoringResponse],
    user_input: str,
    evidence: Sequence[Evidence],
    *,
    task_id: str,
) -> MonitoringResponse:
    """Run the no-tool salvage request and apply the citation check."""
    digest, citable = evidence_digest(evidence)
    result = await agent.run(
        f"{user_input}\n\n<gathered-evidence>\n{digest}\n</gathered-evidence>",
        usage_limits=SALVAGE_USAGE_LIMITS,
    )
    response, outcome = check_salvaged(result.output, citable)
    logger.warning(
        "%s outcome=%s task_id=%s results=%d citable=%d",
        SALVAGE_MARKER,
        outcome,
        task_id,
        len(evidence),
        len(citable),
        extra={"salvage_outcome": outcome, "monitoring_task_id": task_id},
    )
    return response

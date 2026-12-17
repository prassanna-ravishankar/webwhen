"""Cutover step 5: each watch's mem0 memories, condensed into tasks.agent_notes.

    notes.py emit EXPORT OUT.sql [--kube-context CTX]
        For every watch in the freeze EXPORT (completed ones too), read its mem0
        memories (scope: the watch's user_id and app_id = task id, as the Python
        agent writes them), condense them, and write one
        `UPDATE tasks SET agent_notes = ... WHERE id = ...;` per watch with notes
        to OUT.sql. Apply it after `migrate.py load`:
            npx wrangler d1 execute webwhen --remote --file OUT.sql --yes
    notes.py verify OUT.sql --local --persist-to DIR | --remote
        D1's agent_notes digest equals the one OUT.sql was written with.

The mem0 key is read in-process from the GKE torale-secrets Secret (namespace
torale) and never printed. Output is counts and digests, never note text;
OUT.sql holds the notes, so keep it outside the repo.

Condensing is mechanical: newest first (updated_at, else created_at), exact
duplicates dropped (whitespace and case folded, the newest kept), one "- " line
each, then cut to MEMORY_MAX_TOKENS with judge.ts's fitTokens rule and the
partial last line dropped, so the judge seeds its block from the notes unchanged.

mem0's get_all is read as ONE page of PAGE_SIZE per watch: smaller pages
duplicate and skip entries. A watch with more is refused, not truncated.
Staging and prod share a mem0 project; the scope is prod's user ids only,
because they come from the prod export.
"""

import argparse
import base64
import hashlib
import json
import math
import os
import re
import subprocess
import time
from collections.abc import Callable, Iterable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

from migrate import D1_MAX_STATEMENT_BYTES, d1_literal, d1_query, read_export, target_args

KUBE_CONTEXT = "gke_baldmaninc_us-central1_clusterkit"
NAMESPACE = "torale"
PAGE_SIZE = 1000
LIST_ATTEMPTS = 4
RETRY_DELAY = 5.0  # seconds, times the attempt number
MEMORY_MAX_TOKENS = 1500  # judge.ts MEMORY_MAX_TOKENS
DIGEST_LINE = re.compile(r"^-- notes: (\d+) watches, digest ([0-9a-f]{64})$")

# JavaScript's \s, which judge.ts's estimate splits words on (Python's \s
# differs: it includes \x1c-\x1f and lacks \ufeff).
_JS_SPACE = re.compile(
    "[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+"
)


class Mem0(Protocol):
    def get_all(self, *, filters: dict, page: int, page_size: int) -> dict[str, Any]: ...


def estimate_tokens(text: str) -> int:
    """judge.ts's estimate: max(length / 4, words * 1.3), length in UTF-16 units."""
    utf16 = len(text.encode("utf-16-le")) // 2
    words = len([w for w in _JS_SPACE.split(text) if w])
    return math.ceil(max(utf16 / 4, words * 1.3))


def _utf16_prefix(text: str, units: int) -> str:
    """text's first `units` UTF-16 units (JS slice), one fewer if that splits a pair."""
    raw = text.encode("utf-16-le", "surrogatepass")[: 2 * units]
    if raw and 0xD800 <= int.from_bytes(raw[-2:], "little") <= 0xDBFF:
        raw = raw[:-2]
    return raw.decode("utf-16-le")


def fit_tokens(text: str, max_tokens: int = MEMORY_MAX_TOKENS) -> str:
    """judge.ts fitTokens: cut to 90% and back to the last space until it fits.

    Lengths are UTF-16 units, as in JS; the one difference is that a cut is never
    made inside a surrogate pair."""
    out = text
    while estimate_tokens(out) > max_tokens:
        cut = _utf16_prefix(out, math.floor(len(out.encode("utf-16-le")) // 2 * 0.9))
        out = cut[: max(0, cut.rfind(" "))] or cut
    return out


def _when(m: dict[str, Any]) -> datetime:
    """A memory's last change; missing or unreadable is oldest."""
    try:
        when = datetime.fromisoformat(str(m.get("updated_at") or m.get("created_at")))
    except ValueError:
        return datetime.min.replace(tzinfo=UTC)
    return when if when.tzinfo else when.replace(tzinfo=UTC)


def condense(memories: Iterable[dict[str, Any]], max_tokens: int = MEMORY_MAX_TOKENS) -> str:
    """Newest first, duplicates dropped, one line each, cut to fit the memory block."""
    newest = sorted(memories, key=_when, reverse=True)
    seen: set[str] = set()
    lines: list[str] = []
    for m in newest:
        # A lone surrogate can't be stored or encoded: replace it.
        raw = str(m.get("memory") or "").encode("utf-8", "replace").decode()
        text = " ".join(raw.split())
        key = text.casefold()
        if text and key not in seen:
            seen.add(key)
            lines.append(f"- {text}")
    full = "\n".join(lines)
    fit = fit_tokens(full, max_tokens)
    # A cut ends inside a line: drop that line when a whole one comes before it.
    end = fit.rfind("\n")
    return fit if fit == full or end < 0 else fit[:end]


def watch_memories(
    mem0: Mem0, user_id: str, task_id: str, sleep: Callable[[float], None] = time.sleep
) -> list[dict[str, Any]]:
    filters = {"AND": [{"user_id": user_id}, {"app_id": task_id}]}
    for attempt in range(1, LIST_ATTEMPTS + 1):
        try:
            page = mem0.get_all(filters=filters, page=1, page_size=PAGE_SIZE)
            break
        except Exception as e:  # mem0 raises its own types for 429 and network errors
            if attempt == LIST_ATTEMPTS:
                # from None: the chain could echo a response body.
                raise SystemExit(
                    f"watch {task_id}: mem0 get_all failed: {type(e).__name__}"
                ) from None
            sleep(RETRY_DELAY * attempt)
    if page.get("next"):
        raise SystemExit(f"watch {task_id}: more than {PAGE_SIZE} memories; raise PAGE_SIZE")
    return page.get("results") or []


def notes_digest(notes: dict[str, str]) -> str:
    """Order-free digest of (task id, notes) pairs, the same over the SQL and D1."""
    lines = sorted(f"{task_id}\t{text}" for task_id, text in notes.items())
    return hashlib.sha256("\n".join(lines).encode()).hexdigest()


def build_notes(
    roster: list[dict[str, str]], mem0: Mem0, sleep: Callable[[float], None] = time.sleep
) -> tuple[dict[str, str], dict[str, int]]:
    notes: dict[str, str] = {}
    counts = {"watches": len(roster), "memories": 0, "with_notes": 0, "cut": 0}
    for watch in roster:
        memories = watch_memories(mem0, watch["user_id"], watch["id"], sleep)
        counts["memories"] += len(memories)
        text = condense(memories)
        if not text:
            continue
        notes[watch["id"]] = text
        counts["with_notes"] += 1
        counts["cut"] += condense(memories, max_tokens=10**9) != text
    return notes, counts


def update_sql(notes: dict[str, str]) -> list[str]:
    statements = [
        f"UPDATE tasks SET agent_notes = {d1_literal('text', text)} "
        f"WHERE id = {d1_literal('text', task_id)};"
        for task_id, text in sorted(notes.items())
    ]
    longest = max((len(s.encode()) for s in statements), default=0)
    if longest > D1_MAX_STATEMENT_BYTES:
        raise SystemExit(f"a statement exceeds D1's {D1_MAX_STATEMENT_BYTES} byte limit")
    return statements


def roster_of(export_path: Path) -> list[dict[str, str]]:
    """Every watch, completed ones too: a completed watch can be reactivated."""
    tasks = read_export(export_path).rows.get("tasks", [])
    return [{"id": str(t["id"]), "user_id": str(t["user_id"])} for t in tasks]


def mem0_key(context: str, run: Callable[..., Any] = subprocess.run) -> str:
    out = run(
        [
            "kubectl",
            "--context",
            context,
            "-n",
            NAMESPACE,
            "get",
            "secret",
            "torale-secrets",
            "-o",
            "jsonpath={.data.MEM0_API_KEY}",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if out.returncode != 0 or not out.stdout:
        raise SystemExit("could not read MEM0_API_KEY from torale-secrets")
    return base64.b64decode(out.stdout).decode().strip()


def mem0_client(key: str) -> Mem0:
    os.environ["MEM0_TELEMETRY"] = "false"  # before the import: mem0 reports usage otherwise
    from mem0 import MemoryClient

    return MemoryClient(api_key=key)


def cmd_emit(args: argparse.Namespace) -> None:
    roster = roster_of(Path(args.export))
    notes, counts = build_notes(roster, mem0_client(mem0_key(args.kube_context)))
    digest = notes_digest(notes)
    header = f"-- notes: {len(notes)} watches, digest {digest}"
    Path(args.out).write_text("\n".join([header, *update_sql(notes)]) + "\n", encoding="utf-8")
    print(json.dumps({**counts, "digest": digest}))


def cmd_verify(args: argparse.Namespace) -> None:
    first = Path(args.sql).read_text(encoding="utf-8").splitlines()[0]
    m = DIGEST_LINE.match(first)
    if not m:
        raise SystemExit("not a notes.py SQL file")
    rows = d1_query(
        target_args(args), "SELECT id, agent_notes FROM tasks WHERE agent_notes IS NOT NULL"
    )
    got = notes_digest({r["id"]: r["agent_notes"] for r in rows})
    ok = len(rows) == int(m[1]) and got == m[2]
    print(json.dumps({"expected": int(m[1]), "d1": len(rows), "digest_equal": got == m[2]}))
    if not ok:
        raise SystemExit(1)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("emit")
    p.add_argument("export")
    p.add_argument("out")
    p.add_argument("--kube-context", default=KUBE_CONTEXT)
    p.set_defaults(func=cmd_emit)
    p = sub.add_parser("verify")
    p.add_argument("sql")
    where = p.add_mutually_exclusive_group(required=True)
    where.add_argument("--local", action="store_true")
    where.add_argument("--remote", action="store_true")
    p.add_argument("--persist-to")
    p.set_defaults(func=cmd_verify)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()

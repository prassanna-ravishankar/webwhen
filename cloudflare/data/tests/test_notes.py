"""notes.py on synthetic memories and a fake mem0 client."""

import base64
import hashlib
import json
import sqlite3
from types import SimpleNamespace

import pytest

from notes import (
    DIGEST_LINE,
    MEMORY_MAX_TOKENS,
    PAGE_SIZE,
    build_notes,
    condense,
    estimate_tokens,
    fit_tokens,
    mem0_key,
    notes_digest,
    roster_of,
    update_sql,
)

# Inputs to judge.ts's fitTokens, with what Node returns for each: the input's
# estimate, then the output's length (UTF-16 units), estimate and sha256 prefix.
JS_CASES = {
    "words": (" ".join(f"note{i}" for i in range(3000)), 6473, 5881, 1471, "89748fc30ad58af3"),
    "nbsp": ("\u00a0".join(f"w{i}" for i in range(1400)), 1823, 5313, 1393, "0226ff2556a9aa31"),
    "bom": ("\ufeff".join(f"w{i}" for i in range(1400)), 1823, 5313, 1393, "8630c0d29e358c8b"),
    "fs": ("\x1c".join(f"w{i}" for i in range(1400)), 1823, 5904, 1476, "276fab011bb3d20c"),
}


@pytest.mark.parametrize("name", JS_CASES)
def test_fit_tokens_matches_judge_ts(name):
    text, est, length, fit_est, digest = JS_CASES[name]
    fit = fit_tokens(text, 1500)
    assert estimate_tokens(text) == est
    assert (len(fit), estimate_tokens(fit)) == (length, fit_est)
    assert hashlib.sha256(fit.encode()).hexdigest()[:16] == digest


def test_estimate_counts_utf16_units():
    # Node: 800 "😀x<i>" joined by spaces is 5489 UTF-16 units, estimate 1373.
    text = " ".join(f"\U0001f600x{i}" for i in range(800))
    assert estimate_tokens(text) == 1373
    assert fit_tokens(text, 1500) == text
    assert estimate_tokens(fit_tokens(text * 3, 1500)) <= 1500


def mem(text, updated, created="2026-01-01T00:00:00Z", **extra):
    return {
        "id": f"m-{text[:8]}",
        "memory": text,
        "updated_at": updated,
        "created_at": created,
        **extra,
    }


def test_condense_newest_first_dedupes_and_skips_empty():
    notes = condense(
        [
            mem("Prices post at 09:00 UTC", "2026-03-01T00:00:00Z"),
            mem("prices  post at 09:00 utc", "2026-05-01T00:00:00Z"),  # newer duplicate
            mem("Use the vendor's RSS feed", "2026-04-01T00:00:00Z"),
            mem("   ", "2026-06-01T00:00:00Z"),
            {"memory": "No timestamps at all"},
        ]
    )
    assert notes.splitlines() == [
        "- prices post at 09:00 utc",
        "- Use the vendor's RSS feed",
        "- No timestamps at all",
    ]


def test_condense_keeps_the_newest_within_the_cap():
    memories = [
        mem(f"fact {i} " + "word " * 40, f"2026-01-01T00:{i // 60:02d}:{i % 60:02d}Z")
        for i in range(200)
    ]
    notes = condense(memories)
    assert estimate_tokens(notes) <= MEMORY_MAX_TOKENS
    assert notes.startswith("- fact 199 ")
    assert "fact 0 " not in notes


class FakeMem0:
    def __init__(self, by_scope, next_for=()):
        self.by_scope, self.next_for, self.calls = by_scope, set(next_for), []

    def get_all(self, *, filters, page, page_size):
        self.calls.append((filters, page, page_size))
        user, app = filters["AND"][0]["user_id"], filters["AND"][1]["app_id"]
        return {
            "results": self.by_scope.get((user, app), []),
            "next": "https://example.invalid/next" if app in self.next_for else None,
        }


ROSTER = [
    {"id": "t1", "user_id": "u1"},
    {"id": "t2", "user_id": "u1"},
    {"id": "t3", "user_id": "u2"},
]


def test_build_notes_reads_one_page_per_watch_in_its_scope():
    fake = FakeMem0(
        {
            ("u1", "t1"): [mem("Check the press page", "2026-02-01T00:00:00Z")],
            ("u2", "t3"): [mem("word " * 2000, "2026-02-01T00:00:00Z")],
            # A staging user's memory for the same task id is never read.
            ("u-staging", "t1"): [mem("staging note", "2026-02-01T00:00:00Z")],
        }
    )
    notes, counts = build_notes(ROSTER, fake)
    assert fake.calls == [
        ({"AND": [{"user_id": w["user_id"]}, {"app_id": w["id"]}]}, 1, PAGE_SIZE) for w in ROSTER
    ]
    assert notes["t1"] == "- Check the press page"
    assert "t2" not in notes
    assert estimate_tokens(notes["t3"]) <= MEMORY_MAX_TOKENS
    assert counts == {"watches": 3, "memories": 2, "with_notes": 2, "cut": 1}


def test_a_second_page_is_refused_not_truncated():
    with pytest.raises(SystemExit, match="more than 1000 memories"):
        build_notes(ROSTER, FakeMem0({}, next_for={"t2"}))


def test_sql_round_trips_through_sqlite_with_the_header_digest():
    notes = {
        "t1": "- it's due at 09:00\n- BEGIN TRANSACTION; COMMIT; are plain words here",
        "t2": "- caf\u00e9 \U0001f600",
    }
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE tasks (id TEXT PRIMARY KEY, agent_notes TEXT)")
    db.executemany("INSERT INTO tasks (id) VALUES (?)", [("t1",), ("t2",), ("t3",)])
    statements = update_sql(notes)
    assert all("BEGIN TRANSACTION" not in s for s in statements)  # wrangler strips it
    for s in statements:
        db.execute(s)
    rows = db.execute("SELECT id, agent_notes FROM tasks WHERE agent_notes IS NOT NULL").fetchall()
    assert dict(rows) == notes
    header = f"-- notes: {len(notes)} watches, digest {notes_digest(notes)}"
    m = DIGEST_LINE.match(header)
    assert m and m[2] == notes_digest(dict(rows))


def test_roster_skips_completed_watches(tmp_path):
    lines = [
        {"meta": {"snapshot_at": "2026-12-21T00:00:00+00:00"}},
        {"table": "tasks", "columns": {"id": "uuid", "user_id": "uuid", "state": "varchar"}},
        {"table": "tasks", "row": {"id": "t1", "user_id": "u1", "state": "active"}},
        {"table": "tasks", "row": {"id": "t2", "user_id": "u1", "state": "paused"}},
        {"table": "tasks", "row": {"id": "t3", "user_id": "u2", "state": "completed"}},
        {"end": {"rows": {"tasks": 3}}},
    ]
    path = tmp_path / "freeze.jsonl"
    path.write_text("".join(json.dumps(x) + "\n" for x in lines))
    assert roster_of(path) == [{"id": "t1", "user_id": "u1"}, {"id": "t2", "user_id": "u1"}]


def test_mem0_key_is_read_from_the_secret_and_not_printed(capsys):
    seen = []

    def run(cmd, **_):
        seen.append(cmd)
        return SimpleNamespace(returncode=0, stdout=base64.b64encode(b"m0-synthetic\n").decode())

    assert mem0_key("ctx", run) == "m0-synthetic"
    assert seen[0][:5] == ["kubectl", "--context", "ctx", "-n", "torale"]
    assert "m0-synthetic" not in capsys.readouterr().out
    with pytest.raises(SystemExit, match="could not read"):
        mem0_key("ctx", lambda *a, **k: SimpleNamespace(returncode=1, stdout=""))

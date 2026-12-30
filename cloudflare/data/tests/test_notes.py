"""notes.py on synthetic memories and a fake mem0 client."""

import base64
import hashlib
import json
import re
import sqlite3
from types import SimpleNamespace

import pytest

import notes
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

re_line = re.compile(r"- line \d+ abc")

# Inputs to judge.ts's fitTokens, with what Node returns for each: the input's
# estimate, then the output's length (UTF-16 units), estimate and sha256 prefix.
JS_CASES = {
    "words": (" ".join(f"note{i}" for i in range(3000)), 6473, 5881, 1471, "89748fc30ad58af3"),
    "nbsp": ("\u00a0".join(f"w{i}" for i in range(1400)), 1823, 5313, 1393, "0226ff2556a9aa31"),
    "bom": ("\ufeff".join(f"w{i}" for i in range(1400)), 1823, 5313, 1393, "8630c0d29e358c8b"),
    "fs": ("\x1c".join(f"w{i}" for i in range(1400)), 1823, 5904, 1476, "276fab011bb3d20c"),
}

# Cuts through astral characters, with Node's output length (UTF-16 units) and
# sha256 prefix.
JS_ASTRAL = {
    "emoji_words": (" ".join(f"\U0001f600x{i}" for i in range(2000)), 5741, "c02f8a7b1ddb477f"),
    "emoji_dense": (
        " ".join(f"\U0001f600\U0001f680\U0001f600w{i}" for i in range(900)),
        5752,
        "25a73c60edf9e961",
    ),
    "cjk": (" ".join(f"\u6f22\u5b57\U00020000{i}" for i in range(900)), 5737, "0a1fff55df211c26"),
}


@pytest.mark.parametrize("name", JS_CASES)
def test_fit_tokens_matches_judge_ts(name):
    text, est, length, fit_est, digest = JS_CASES[name]
    fit = fit_tokens(text, 1500)
    assert estimate_tokens(text) == est
    assert (len(fit), estimate_tokens(fit)) == (length, fit_est)
    assert hashlib.sha256(fit.encode()).hexdigest()[:16] == digest


@pytest.mark.parametrize("name", JS_ASTRAL)
def test_fit_tokens_cuts_in_utf16_units_like_judge_ts(name):
    text, units, digest = JS_ASTRAL[name]
    fit = fit_tokens(text, 1500)
    assert len(fit.encode("utf-16-le")) // 2 == units
    assert hashlib.sha256(fit.encode()).hexdigest()[:16] == digest


def test_a_cut_never_splits_a_surrogate_pair():
    # 0.9 of 11 units is 9: JS would keep a lone high surrogate; this steps back.
    text = "abcdefgh\U0001f600x"
    assert fit_tokens(text, 2) == "abcdefgh"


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


def test_condense_orders_by_time_not_by_text():
    notes = condense(
        [
            mem("ten utc", "2026-03-01T10:00:00Z"),
            mem("sixteen utc", "2026-03-01T09:00:00-07:00"),
            mem("naive is utc", "2026-03-01T12:00:00"),
            mem("no time", None, created=None),
        ]
    )
    assert notes.splitlines() == ["- sixteen utc", "- naive is utc", "- ten utc", "- no time"]


def test_condense_drops_a_partial_last_line_but_keeps_a_lone_one():
    many = condense(
        [mem(f"line {i} abc", f"2026-01-01T00:{i // 60:02d}:{i % 60:02d}Z") for i in range(3000)]
    )
    assert all(re_line.fullmatch(line) for line in many.splitlines())
    one = condense([mem("word " * 2000, "2026-01-01T00:00:00Z")])
    assert one.startswith("- word ") and estimate_tokens(one) <= MEMORY_MAX_TOKENS


def test_condense_replaces_a_lone_surrogate():
    assert condense([mem("bad \ud800 char", "2026-01-01T00:00:00Z")]) == "- bad ? char"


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


class FlakyMem0(FakeMem0):
    def __init__(self, fails):
        super().__init__({("u1", "t1"): [mem("kept", "2026-01-01T00:00:00Z")]})
        self.fails = fails

    def get_all(self, **kw):
        if self.fails:
            self.fails -= 1
            raise ConnectionError("synthetic 429")
        return super().get_all(**kw)


def test_get_all_is_retried_then_refused():
    slept = []
    got, _ = build_notes(ROSTER[:1], FlakyMem0(fails=3), sleep=slept.append)
    assert got == {"t1": "- kept"} and len(slept) == 3
    with pytest.raises(SystemExit, match="t1: mem0 get_all failed: ConnectionError"):
        build_notes(ROSTER[:1], FlakyMem0(fails=4), sleep=lambda _: None)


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


def test_roster_keeps_completed_watches(tmp_path):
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
    assert [w["id"] for w in roster_of(path)] == ["t1", "t2", "t3"]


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


def test_emit_then_verify_prints_no_note_text(tmp_path, monkeypatch, capsys):
    lines = [
        {"meta": {"snapshot_at": "2026-12-21T00:00:00+00:00"}},
        {"table": "tasks", "columns": {"id": "uuid", "user_id": "uuid", "state": "varchar"}},
        {"table": "tasks", "row": {"id": "t1", "user_id": "u1", "state": "active"}},
        {"table": "tasks", "row": {"id": "t3", "user_id": "u2", "state": "completed"}},
        {"end": {"rows": {"tasks": 2}}},
    ]
    export = tmp_path / "freeze.jsonl"
    export.write_text("".join(json.dumps(x) + "\n" for x in lines))
    fake = FakeMem0(
        {
            ("u1", "t1"): [mem("SECRET-ISH note one", "2026-02-01T00:00:00Z")],
            ("u2", "t3"): [mem("SECRET-ISH note three", "2026-02-01T00:00:00Z")],
        }
    )
    monkeypatch.setattr(notes, "mem0_key", lambda ctx: "m0-synthetic")
    monkeypatch.setattr(notes, "mem0_client", lambda key: fake)
    out = tmp_path / "notes.sql"
    notes.cmd_emit(SimpleNamespace(export=str(export), out=str(out), kube_context="ctx"))
    printed = json.loads(capsys.readouterr().out)
    assert printed["with_notes"] == 2 and len(printed["digest"]) == 64

    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.execute("CREATE TABLE tasks (id TEXT PRIMARY KEY, agent_notes TEXT)")
    db.executemany("INSERT INTO tasks (id) VALUES (?)", [("t1",), ("t3",), ("t9",)])
    db.executescript(out.read_text())
    monkeypatch.setattr(notes, "target_args", lambda args: [])
    monkeypatch.setattr(notes, "d1_query", lambda t, sql: [dict(r) for r in db.execute(sql)])
    verify = SimpleNamespace(sql=str(out))
    notes.cmd_verify(verify)
    assert json.loads(capsys.readouterr().out) == {"expected": 2, "d1": 2, "digest_equal": True}

    db.execute("UPDATE tasks SET agent_notes = 'changed' WHERE id = 't3'")
    with pytest.raises(SystemExit):
        notes.cmd_verify(verify)
    assert "SECRET-ISH" not in capsys.readouterr().out

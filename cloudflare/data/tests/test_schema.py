"""The D1 migration, spec.py and the production Postgres schema agree."""

import re
import sqlite3
from pathlib import Path

import pytest

from spec import ALL_TABLES, D1_ONLY, TABLES

HERE = Path(__file__).resolve().parent
MIGRATION = HERE.parent.parent / "webwhen" / "migrations" / "0001_init.sql"
PG_SCHEMA = HERE / "pg_schema.sql"


def _d1_columns() -> dict[str, set[str]]:
    db = sqlite3.connect(":memory:")
    for migration in sorted(MIGRATION.parent.glob("*.sql")):
        db.executescript(migration.read_text())
    tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
    return {t: {c[1] for c in db.execute(f"PRAGMA table_info({t})")} for t in tables}


def _pg_columns() -> dict[str, set[str]]:
    columns: dict[str, set[str]] = {}
    sql = PG_SCHEMA.read_text()
    for name, body in re.findall(r"CREATE TABLE (\w+) \((.*?)\n\);", sql, re.S):
        names = set()
        for line in body.splitlines():
            word = line.strip().split(" ", 1)[0]
            if word and word.upper() not in {"CONSTRAINT", "CHECK", "PRIMARY", "UNIQUE"}:
                names.add(word)
        columns[name] = names
    return columns


def test_d1_migration_matches_spec():
    d1 = _d1_columns()
    for name, spec in TABLES.items():
        assert d1[name] == set(spec.columns) | D1_ONLY.get(name, frozenset()), name


def test_spec_covers_every_production_table_and_column():
    pg = _pg_columns()
    assert set(pg) == set(ALL_TABLES)
    for name, cols in pg.items():
        expected = set(ALL_TABLES[name].columns)
        if name == "apscheduler_jobs":
            cols = cols - {"job_state"}  # exported without the pickled job
        assert cols == expected, name


def test_d1_enforces_foreign_keys_and_checks():
    db = sqlite3.connect(":memory:")
    db.executescript(MIGRATION.read_text())
    db.execute("PRAGMA foreign_keys = ON")
    try:
        db.execute("INSERT INTO tasks (user_id, name) VALUES ('missing-user', 'x')")
    except sqlite3.IntegrityError:
        pass
    else:
        raise AssertionError("a task for a missing user was accepted")
    db.execute("INSERT INTO users (clerk_user_id, email) VALUES ('c1', 'a@example.test')")
    user = db.execute("SELECT id, created_at FROM users").fetchone()
    uuid4 = r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    assert re.fullmatch(uuid4, user[0])
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z", user[1])


def _index_names(sql: str) -> set[str]:
    return set(re.findall(r"CREATE (?:UNIQUE )?INDEX (\w+)", sql))


def test_d1_has_every_production_index():
    pg = _index_names(PG_SCHEMA.read_text()) - {"ix_apscheduler_jobs_next_run_time"}
    assert pg == _index_names(MIGRATION.read_text())


def test_d1_refuses_a_timestamp_in_another_format():
    db = sqlite3.connect(":memory:")
    db.executescript(MIGRATION.read_text())
    insert = "INSERT INTO waitlist (email, created_at) VALUES (?, ?)"
    db.execute(insert, ("a@example.test", "2026-12-14T09:07:00.000001Z"))
    for bad in ("2026-12-14T09:07:00.000Z", "2026-12-14T09:07:00.00000aZ", "2026-12-14 09:07:00"):
        with pytest.raises(sqlite3.IntegrityError):
            db.execute(insert, ("b@example.test", bad))

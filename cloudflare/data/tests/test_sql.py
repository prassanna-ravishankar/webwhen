"""The SQL generators, without a database."""

import pytest

from migrate import Export, d1_literal, reverse_sql
from spec import TABLES


def test_wrangler_transaction_text_never_reaches_the_file():
    literal = d1_literal("text", "a BEGIN TRANSACTION; b COMMIT; it's")
    assert "BEGIN TRANSACTION" not in literal
    assert literal == "'a BEGIN TRANS' || 'ACTION; b COMMIT; it''s'"


def _export(rows):
    cols = {c: "x" for c in TABLES["reserved_usernames"].columns}
    return Export({}, {"reserved_usernames": cols}, {"reserved_usernames": rows})


def test_reverse_refuses_duplicate_keys():
    dup = _export([{"username": "a"}, {"username": "a"}])
    with pytest.raises(SystemExit, match="duplicate"):
        reverse_sql(_export([]), dup)


def test_reverse_guards_row_counts_and_restores_uniques():
    sql = "\n".join(reverse_sql(_export([{"username": "a"}]), _export([{"username": "b"}]))[0])
    assert "(SELECT count(*) FROM reserved_usernames) <> 1" in sql
    assert sql.index("EXECUTE r.drop_sql") < sql.index("DELETE") < sql.index("INSERT INTO reserved")
    assert sql.index("INSERT INTO reserved") < sql.index("EXECUTE r.create_sql")
    assert "DISABLE TRIGGER USER" in sql and "ENABLE TRIGGER USER" in sql

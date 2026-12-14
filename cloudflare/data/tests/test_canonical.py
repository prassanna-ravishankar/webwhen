"""The canonical form makes a Postgres row and its D1 copy compare equal."""

import pytest

from canonical import canonical_row, canonical_value, dump_json, load_json, table_digest
from spec import Table

TABLE = Table(
    pk="id",
    columns={
        "id": "uuid",
        "at": "ts",
        "doc": "json",
        "tags": "text_array",
        "flag": "bool",
        "n": "int",
        "note": "text",
    },
)

# One synthetic row as Postgres exports it and as D1 reads it back.
FROM_PG = {
    "id": "6F1C2E0A-1B2C-4D3E-8F90-0A1B2C3D4E5F",
    "at": "2026-03-01T09:30:00.123456+05:30",
    "doc": '{"b": [1, 2.50, {"z": null}], "a": "naïve \\"quoted\\""}',
    "tags": ["email", "it's", None],
    "flag": True,
    "n": 7,
    "note": "line one\nline two",
}
FROM_D1 = {
    "id": "6f1c2e0a-1b2c-4d3e-8f90-0a1b2c3d4e5f",
    "at": "2026-03-01T04:00:00.123456Z",
    "doc": '{"a":"naïve \\"quoted\\"","b":[1,2.50,{"z":null}]}',
    "tags": '["email","it\'s",null]',
    "flag": 1,
    "n": 7,
    "note": "line one\nline two",
}


def test_same_row_from_either_engine_is_identical():
    assert canonical_row(TABLE, FROM_PG) == canonical_row(TABLE, FROM_D1)


def test_digest_ignores_row_order_and_engine():
    other = {**FROM_D1, "id": "00000000-0000-4000-8000-000000000001", "n": 8}
    assert table_digest(TABLE, [FROM_PG, other]) == table_digest(TABLE, [other, FROM_D1])


@pytest.mark.parametrize(
    "column,changed",
    [
        ("at", "2026-03-01T04:00:00.123457Z"),
        ("doc", '{"a":"naïve \\"quoted\\"","b":[1,2.5,{"z":null}]}'),
        ("tags", '["email","it\'s"]'),
        ("flag", 0),
        ("note", "line one\r\nline two"),
    ],
)
def test_digest_sees_a_one_value_change(column, changed):
    assert table_digest(TABLE, [FROM_D1]) != table_digest(TABLE, [{**FROM_D1, column: changed}])


def test_json_numbers_stay_exact():
    text = '{"big": 12345678901234567890, "tiny": 0.1000000000000000055511151231257827}'
    assert dump_json(load_json(text)) == (
        '{"big":12345678901234567890,"tiny":0.1000000000000000055511151231257827}'
    )
    assert canonical_value("json", "1.50") == "1.50"


def test_naive_timestamp_is_refused():
    with pytest.raises(ValueError, match="time zone"):
        canonical_value("ts", "2026-03-01T04:00:00")


def test_missing_or_extra_column_is_refused():
    with pytest.raises(ValueError, match="differ from the spec"):
        canonical_row(TABLE, {k: v for k, v in FROM_D1.items() if k != "note"})


def test_duplicate_primary_key_is_refused():
    with pytest.raises(ValueError, match="duplicate"):
        table_digest(TABLE, [FROM_PG, FROM_D1])


def test_json_null_is_not_sql_null():
    assert canonical_value("json", "null") == "null"
    assert canonical_value("json", None) is None


@pytest.mark.parametrize(
    ("text", "plain"), [("1E+2", "100"), ("-0", "0"), ("-0.0", "0.0"), ("1e-7", "0.0000001")]
)
def test_json_numbers_print_as_postgres_does(text, plain):
    assert canonical_value("json", text) == plain


def test_errors_name_the_column_not_the_value():
    row = {**FROM_PG, "flag": "secret-looking value"}
    with pytest.raises(ValueError) as e:
        canonical_row(TABLE, row)
    assert "flag" in str(e.value) and "secret" not in str(e.value)

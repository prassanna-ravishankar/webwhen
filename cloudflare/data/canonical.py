"""One canonical form for a row, whichever engine it was read from.

A Postgres export and a D1 readback hold the same row in different shapes:
timestamps with offsets vs canonical text, JSON arrays vs JSON text, booleans
vs 0/1. Both go through canonical_row, so a per-table checksum compares data,
not encodings. JSON numbers are parsed as Decimal, so no float rounding can
hide or invent a difference. A JSON column's canonical form is its JSON text,
so a stored JSON null ("null") stays distinct from SQL NULL (None).

Errors name the column and the problem, never the value: values are user data.
"""

import hashlib
import json
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

from spec import Table

TS_FORMAT = "%Y-%m-%dT%H:%M:%S.%fZ"


def dump_json(value: Any) -> str:
    """Deterministic JSON text: sorted keys, no spaces, Decimal kept exact."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError("non-finite number in JSON")
        # Plain notation, as Postgres numeric prints it: 1E+2 is 100, -0 is 0.
        text = format(value, "f")
        return text.lstrip("-") if value == 0 else text
    if isinstance(value, float):
        raise TypeError("floats are parsed as Decimal; a float here is a bug")
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(dump_json(v) for v in value) + "]"
    if isinstance(value, dict):
        items = sorted(value.items())
        return "{" + ",".join(f"{dump_json(k)}:{dump_json(v)}" for k, v in items) + "}"
    raise TypeError(f"cannot encode {type(value).__name__} as JSON")


def load_json(text: str) -> Any:
    return json.loads(text, parse_float=Decimal)


def canonical_ts(value: str | datetime) -> str:
    parsed = value if isinstance(value, datetime) else datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError("timestamp without a time zone")
    return parsed.astimezone(UTC).strftime(TS_FORMAT)


def canonical_value(kind: str, value: Any) -> Any:
    """The canonical form of one column value, from either engine."""
    if value is None:
        return None
    match kind:
        case "uuid":
            return str(value).lower()
        case "text":
            return str(value)
        case "int":
            if isinstance(value, bool) or int(value) != value:
                raise ValueError("not an integer")
            return int(value)
        case "bool":
            if value not in (True, False, 0, 1):
                raise ValueError("not a boolean")
            return bool(value)
        case "float":
            return repr(float(value))
        case "ts":
            return canonical_ts(value)
        case "json":
            return dump_json(load_json(value) if isinstance(value, str) else value)
        case "text_array":
            items = load_json(value) if isinstance(value, str) else value
            if not isinstance(items, list) or any(
                not (i is None or isinstance(i, str)) for i in items
            ):
                raise ValueError("not a text array")
            return items
    raise ValueError(f"unknown column kind {kind!r}")


def canonical_row(table: Table, row: dict[str, Any]) -> dict[str, Any]:
    if set(row) != set(table.columns):
        missing, extra = set(table.columns) - set(row), set(row) - set(table.columns)
        raise ValueError(f"row columns differ from the spec: missing {missing}, extra {extra}")
    out = {}
    for col, kind in table.columns.items():
        try:
            out[col] = canonical_value(kind, row[col])
        except (ValueError, TypeError) as e:
            raise ValueError(f"column {col}: {e}") from None
    return out


def table_digest(table: Table, rows: list[dict[str, Any]]) -> tuple[int, str]:
    """Row count and SHA-256 over canonical rows in primary-key order."""
    canonical = [canonical_row(table, r) for r in rows]
    canonical.sort(key=lambda r: r[table.pk])
    keys = [r[table.pk] for r in canonical]
    if len(set(keys)) != len(keys):
        raise ValueError("duplicate primary keys")
    digest = hashlib.sha256()
    for r in canonical:
        digest.update(dump_json(r).encode())
        digest.update(b"\n")
    return len(canonical), digest.hexdigest()

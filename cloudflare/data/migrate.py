"""Move webwhen's data from Postgres to D1, check it, and move it back.

Subcommands (exports are JSON lines from export_pg.py, or from `readback`;
a .gz name is read as gzip):

    check EXPORT                       validate a Postgres export against spec.py;
                                       counts, and the scheduler pre-check
    load EXPORT --target ...           apply D1 migrations, then load every row
    readback OUT --target ...          export D1 in the same envelope
    compare A B                        per-table count and checksum; exit 1 on
                                       any difference
    reverse FREEZE CURRENT OUT.sql     Postgres SQL that turns FREEZE into
                                       CURRENT (upserts and deletes), for rollback

Targets: --local --persist-to DIR (a local D1 under DIR, never in the repo)
or --remote. Output reports counts and checksums only, never row contents.

Both directions assume the source takes no writes while it is read: Postgres
is frozen (API scaled to 0) before the cutover export. Fence Worker traffic
and drain background work before rollback (see ROLLBACK.md). `readback` reads D1 twice and
refuses if the passes differ. The rollback SQL refuses to run if Postgres row
counts are not the freeze export's. It is one transaction; apply it so that an
error stops it (psql -v ON_ERROR_STOP=1 -f, or a single asyncpg execute) as the
role that owns the tables, since it drops and recreates unique constraints
and disables triggers for its duration.
"""

import argparse
import gzip
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from canonical import TS_FORMAT, canonical_row, dump_json, table_digest
from spec import ALL_TABLES, ARCHIVE_ONLY, D1_ONLY, LOAD_ORDER, NOT_COPIED, TABLES, Table

WORKER_DIR = Path(__file__).resolve().parent.parent / "webwhen"
DATABASE = "webwhen"
READ_PAGE = 500
# D1's per-statement limit; a longer INSERT would fail on remote D1.
D1_MAX_STATEMENT_BYTES = 100_000


class Export:
    def __init__(self, meta: dict, columns: dict[str, dict[str, str]], rows: dict[str, list[dict]]):
        self.meta, self.columns, self.rows = meta, columns, rows


def read_export(path: Path) -> Export:
    meta: dict = {}
    columns: dict[str, dict[str, str]] = {}
    rows: dict[str, list[dict]] = {}
    end = None
    opener = gzip.open if path.suffix == ".gz" else open
    try:
        with opener(path, "rt", encoding="utf-8") as f:
            lines = f.readlines()
    except (EOFError, gzip.BadGzipFile) as e:
        raise SystemExit(f"{path.name}: gzip stream is cut off ({e}); export is incomplete") from e
    for line in lines:
        record = json.loads(line)
        if end is not None:
            raise SystemExit(f"{path.name}: data after the end line")
        if "meta" in record:
            meta = record["meta"]
        elif "columns" in record:
            columns[record["table"]] = record["columns"]
            rows.setdefault(record["table"], [])
        elif "end" in record:
            end = record["end"]["rows"]
        else:
            rows[record["table"]].append(record["row"])
    if end is None:
        raise SystemExit(f"{path.name}: no end line, so the export is incomplete")
    if end != {table: len(r) for table, r in rows.items()}:
        raise SystemExit(f"{path.name}: row counts differ from its end line; export is incomplete")
    return Export(meta, columns, rows)


def write_export(path: Path, export: Export) -> None:
    with path.open("w", encoding="utf-8") as f:
        f.write(json.dumps({"meta": export.meta}) + "\n")
        for table, cols in export.columns.items():
            f.write(json.dumps({"table": table, "columns": cols}) + "\n")
            for row in export.rows[table]:
                f.write(json.dumps({"table": table, "row": row}, ensure_ascii=False) + "\n")
        counts = {table: len(rows) for table, rows in export.rows.items()}
        f.write(json.dumps({"end": {"rows": counts}}) + "\n")


def validate(export: Export, required: dict[str, Table] = TABLES) -> None:
    """Every exported table and column must be in the spec, and every required table present."""
    problems = []
    for table, cols in export.columns.items():
        spec = ALL_TABLES.get(table)
        if spec is None:
            problems.append(f"table {table} is not in spec.py")
        elif set(cols) != set(spec.columns):
            problems.append(
                f"{table}: columns missing from export {sorted(set(spec.columns) - set(cols))}, "
                f"not in spec {sorted(set(cols) - set(spec.columns))}"
            )
    for table in required:
        if table not in export.columns:
            problems.append(f"table {table} is missing from the export")
    if problems:
        raise SystemExit("export does not match spec.py:\n  " + "\n  ".join(problems))


def digests(export: Export, tables: dict[str, Table]) -> dict[str, tuple[int, str]]:
    return {name: table_digest(spec, export.rows.get(name, [])) for name, spec in tables.items()}


def drain_counts(export: Export) -> dict[str, int]:
    # Both pending (row created, run not started) and running are in flight.
    in_flight = sum(
        1 for e in export.rows.get("task_executions", []) if e["status"] in ("pending", "running")
    )
    # Rows without config_hash predate managed delivery: nothing retries them.
    pending = sum(
        1
        for d in export.rows.get("webhook_deliveries", [])
        if d["config_hash"] is not None and d["delivered_at"] is None and d["failed_at"] is None
    )
    return {"in-flight executions": in_flight, "pending webhook deliveries": pending}


def scheduler_mismatches(export: Export) -> int:
    """Active watches whose scheduler job is missing or disagrees with next_run."""
    jobs = {j["id"]: j["next_run_time"] for j in export.rows.get("apscheduler_jobs", [])}
    bad = 0
    for task in export.rows.get("tasks", []):
        if task["state"] != "active":
            continue
        run_time = jobs.get(f"task-{task['id']}")
        next_run = canonical_row(TABLES["tasks"], task)["next_run"]
        if run_time is None or next_run is None:
            bad += 1
            continue
        from_job = _epoch_to_ts(run_time)
        if from_job[:23] != next_run[:23]:  # job store keeps float seconds
            bad += 1
    return bad


def _epoch_to_ts(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, UTC).strftime(TS_FORMAT)


# --- D1 -----------------------------------------------------------------------


def d1_literal(kind: str, value: Any) -> str:
    if value is None:
        return "NULL"
    if kind == "bool":
        return "1" if value else "0"
    if kind == "int":
        return str(value)
    if kind == "text_array":
        value = dump_json(value)
    # wrangler strips the text "BEGIN TRANSACTION;" and "COMMIT;" from a --file
    # wherever "BEGIN TRANSACTION" appears, even inside a string. Split it so it
    # never appears; SQLite joins the pieces back.
    quoted = "'" + str(value).replace("'", "''") + "'"
    return quoted.replace("BEGIN TRANSACTION", "BEGIN TRANS' || 'ACTION")


def d1_load_sql(export: Export) -> tuple[list[str], int]:
    """INSERTs in load order, then the deferred keys. Returns the longest statement too."""
    statements: list[str] = []
    deferred: list[str] = []
    for name in LOAD_ORDER:
        spec = TABLES[name]
        cols = list(spec.columns)
        for raw in export.rows.get(name, []):
            row = canonical_row(spec, raw)
            values = [
                "NULL" if c in spec.deferred else d1_literal(spec.columns[c], row[c]) for c in cols
            ]
            statements.append(
                f"INSERT INTO {name} ({', '.join(cols)}) VALUES ({', '.join(values)});"
            )
            sets = [
                f"{c} = {d1_literal(spec.columns[c], row[c])}"
                for c in spec.deferred
                if row[c] is not None
            ]
            if sets:
                key = d1_literal(spec.columns[spec.pk], row[spec.pk])
                deferred.append(f"UPDATE {name} SET {', '.join(sets)} WHERE {spec.pk} = {key};")
    statements += deferred
    longest = max((len(s.encode()) for s in statements), default=0)
    return statements, longest


def target_args(args: argparse.Namespace) -> list[str]:
    if args.remote:
        return ["--remote"]
    if not args.persist_to:
        raise SystemExit("--local needs --persist-to DIR (outside the repo)")
    persist = Path(args.persist_to).resolve()
    repo = WORKER_DIR.parent.parent
    if persist.is_relative_to(repo):
        raise SystemExit("--persist-to must be outside the repository")
    return ["--local", "--persist-to", str(persist)]


def wrangler(*cmd: str, capture: bool = False) -> str:
    env = {**os.environ, "CI": "1", "WRANGLER_SEND_METRICS": "false"}
    result = subprocess.run(
        ["npx", "--no-install", "wrangler", *cmd],
        check=False,
        cwd=WORKER_DIR,
        env=env,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        # wrangler echoes failing SQL, and SQLite quotes tokens from it; print only
        # the last lines, with anything quoted removed.
        tail = "\n".join(result.stderr.strip().splitlines()[-5:])
        tail = re.sub(r"'[^']*'|\"[^\"]*\"", "<quoted>", tail)
        raise SystemExit(f"wrangler {cmd[0]} {cmd[1] if len(cmd) > 1 else ''} failed:\n{tail}")
    return result.stdout if capture else ""


def d1_query(target: list[str], sql: str) -> list[dict]:
    out = wrangler("d1", "execute", DATABASE, *target, "--json", "--command", sql, capture=True)
    payload = json.loads(out)
    return [row for result in payload for row in result["results"]]


def cmd_load(args: argparse.Namespace) -> None:
    export = read_export(Path(args.export))
    validate(export, ALL_TABLES)
    target = target_args(args)
    if d1_query(target, "SELECT name FROM sqlite_master WHERE name = 'users'"):
        existing = d1_query(target, "SELECT count(*) AS n FROM users")[0]["n"]
        if existing:
            raise SystemExit("target D1 already holds data; load needs an empty database")
    wrangler("d1", "migrations", "apply", DATABASE, *target)
    statements, longest = d1_load_sql(export)
    print(f"statements: {len(statements)}, longest: {longest} bytes")
    if longest > D1_MAX_STATEMENT_BYTES:
        raise SystemExit(f"a statement exceeds D1's {D1_MAX_STATEMENT_BYTES} byte limit")
    with tempfile.NamedTemporaryFile("w", suffix=".sql", encoding="utf-8", delete=False) as f:
        f.write("\n".join(statements) + "\n")
        sql_path = f.name
    try:
        wrangler("d1", "execute", DATABASE, *target, "--file", sql_path, "--yes")
    finally:
        os.unlink(sql_path)
    print("loaded")


def read_d1(target: list[str]) -> Export:
    columns: dict[str, dict[str, str]] = {}
    rows: dict[str, list[dict]] = {}
    for name, spec in TABLES.items():
        info = d1_query(target, f"PRAGMA table_info({name})")
        if {c["name"] for c in info} != set(spec.columns) | D1_ONLY.get(name, frozenset()):
            raise SystemExit(f"D1 table {name} columns differ from spec.py")
        columns[name] = {c["name"]: c["type"] for c in info if c["name"] in spec.columns}
        select = ", ".join(spec.columns)
        rows[name] = []
        where = ""
        while True:  # keyset paging: no row skipped or repeated by an offset shift
            page = d1_query(
                target, f"SELECT {select} FROM {name}{where} ORDER BY {spec.pk} LIMIT {READ_PAGE}"
            )
            rows[name] += page
            if len(page) < READ_PAGE:
                break
            last = d1_literal(spec.columns[spec.pk], str(page[-1][spec.pk]))
            where = f" WHERE {spec.pk} > {last}"
    return Export({"source": "d1"}, columns, rows)


def cmd_readback(args: argparse.Namespace) -> None:
    target = target_args(args)
    first = read_d1(target)
    second = read_d1(target)
    if digests(first, TABLES) != digests(second, TABLES):
        raise SystemExit("D1 changed during readback; fence traffic, drain writers and retry")
    write_export(Path(args.out), first)
    print(
        f"read back {sum(len(r) for r in first.rows.values())} rows from {len(first.rows)} tables"
    )


# --- checks -------------------------------------------------------------------


def cmd_check(args: argparse.Namespace) -> None:
    export = read_export(Path(args.export))
    validate(export, ALL_TABLES)
    print(f"snapshot_at: {export.meta.get('snapshot_at')}")
    for name, (count, digest) in digests(export, {**TABLES, **ARCHIVE_ONLY}).items():
        print(f"{name:24} {count:>8}  {digest[:16]}")
    for name in NOT_COPIED:
        print(f"{name:24} {len(export.rows.get(name, [])):>8}  (not copied)")
    mismatches = scheduler_mismatches(export)
    print(f"active watches whose scheduler job disagrees with next_run: {mismatches}")


def cmd_compare(args: argparse.Namespace) -> None:
    a, b = read_export(Path(args.a)), read_export(Path(args.b))
    validate(a)
    validate(b)
    da, db = digests(a, TABLES), digests(b, TABLES)
    differ = 0
    print(f"{'table':24} {'rows A':>8} {'rows B':>8}  checksum")
    for name in LOAD_ORDER:
        (na, ha), (nb, hb) = da[name], db[name]
        same = na == nb and ha == hb
        differ += not same
        print(f"{name:24} {na:>8} {nb:>8}  {'equal ' + ha[:16] if same else 'DIFFERENT'}")
    print("all tables equal" if not differ else f"{differ} table(s) differ")
    sys.exit(1 if differ else 0)


# --- reverse (rollback to Postgres) -------------------------------------------


def pg_literal(kind: str, value: Any) -> str:
    if value is None:
        return "NULL"
    if kind == "bool":
        return "TRUE" if value else "FALSE"
    if kind == "int":
        return str(value)
    if kind == "text_array":
        items = ", ".join("NULL" if i is None else _pg_quote(i) for i in value)
        return f"ARRAY[{items}]::text[]"
    if kind == "json":
        return f"{_pg_quote(value)}::jsonb"
    cast = {"uuid": "::uuid", "ts": "::timestamptz"}.get(kind, "")
    return f"{_pg_quote(str(value))}{cast}"


def _pg_quote(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def _keyed(spec: Table, rows: list[dict]) -> dict[Any, dict]:
    keyed: dict[Any, dict] = {}
    for row in (canonical_row(spec, r) for r in rows):
        if row[spec.pk] in keyed:
            raise SystemExit("duplicate primary key in an export; refusing to build rollback SQL")
        keyed[row[spec.pk]] = row
    return keyed


# Run inside the rollback transaction around the row changes. Unique constraints
# and unique indexes (other than primary keys) are dropped first and recreated
# last, so rows can trade unique values (a renamed watch and a new one taking
# its old name) in any order; recreating them checks the final state. User
# triggers are disabled, so updated_at keeps D1's value.
_SAVE_UNIQUES = """CREATE TEMP TABLE rollback_uniques ON COMMIT DROP AS
SELECT format('ALTER TABLE %s DROP CONSTRAINT %I', c.conrelid::regclass, c.conname) AS drop_sql,
       format('ALTER TABLE %s ADD CONSTRAINT %I %s', c.conrelid::regclass, c.conname,
              pg_get_constraintdef(c.oid)) AS create_sql
FROM pg_constraint c
WHERE c.contype = 'u' AND c.conrelid = ANY (ARRAY[{tables}]::regclass[])
UNION ALL
SELECT format('DROP INDEX %s', x.indexrelid::regclass), pg_get_indexdef(x.indexrelid)
FROM pg_index x
WHERE x.indisunique AND NOT x.indisprimary
  AND x.indrelid = ANY (ARRAY[{tables}]::regclass[])
  AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid
                  AND c.conrelid = x.indrelid AND c.contype IN ('p', 'u', 'x'));"""
_RUN = (
    "DO $$ DECLARE r record; BEGIN "
    "FOR r IN SELECT {col} FROM rollback_uniques LOOP EXECUTE r.{col}; END LOOP; END $$;"
)


def reverse_sql(freeze: Export, current: Export) -> tuple[list[str], dict[str, tuple[int, int]]]:
    """One Postgres transaction that turns the freeze snapshot into the current D1 state."""
    blocked = [f"{name}: {count}" for name, count in drain_counts(current).items() if count]
    if blocked:
        raise SystemExit("rollback requires drained writers: " + ", ".join(blocked))
    upserts: list[str] = []
    deferred: list[str] = []
    deletes: list[str] = []
    guards: list[str] = []
    touched: list[str] = []
    summary: dict[str, tuple[int, int]] = {}
    for name in LOAD_ORDER:
        spec = TABLES[name]
        before = _keyed(spec, freeze.rows.get(name, []))
        after = _keyed(spec, current.rows.get(name, []))
        guards.append(
            f"IF (SELECT count(*) FROM {name}) <> {len(before)} THEN "
            f"RAISE EXCEPTION '{name} row count differs from the freeze export'; END IF;"
        )
        # Compare encodings, not values: Decimal("2.5") == Decimal("2.50"), but the
        # checksum (and Postgres jsonb) tell them apart.
        changed = [
            k for k, r in after.items() if k not in before or dump_json(before[k]) != dump_json(r)
        ]
        gone = [k for k in before if k not in after]
        summary[name] = (len(changed), len(gone))
        if name == "tasks":
            # Startup sync rebuilds missing jobs but keeps existing future run
            # times. Drop only obsolete watch jobs before the leader can fire them.
            job_fields = ("state", "next_run", "name", "user_id")
            stale = gone + [
                key
                for key in changed
                if key in before and any(before[key][f] != after[key][f] for f in job_fields)
            ]
            if stale:
                ids = ", ".join(_pg_quote(f"task-{key}") for key in sorted(stale))
                deletes.append(f"DELETE FROM apscheduler_jobs WHERE id IN ({ids});")
        if changed or gone:
            touched.append(name)
        cols = list(spec.columns)
        for key in sorted(changed):
            row = after[key]
            values = [
                "NULL" if c in spec.deferred else pg_literal(spec.columns[c], row[c]) for c in cols
            ]
            updates = [f"{c} = EXCLUDED.{c}" for c in cols if c != spec.pk]
            # A table whose only column is its key has nothing to update.
            action = f"DO UPDATE SET {', '.join(updates)}" if updates else "DO NOTHING"
            upserts.append(
                f"INSERT INTO {name} ({', '.join(cols)}) VALUES ({', '.join(values)}) "
                f"ON CONFLICT ({spec.pk}) {action};"
            )
            if spec.deferred:
                sets = ", ".join(
                    f"{c} = {pg_literal(spec.columns[c], row[c])}" for c in spec.deferred
                )
                pk = pg_literal(spec.columns[spec.pk], key)
                deferred.append(f"UPDATE {name} SET {sets} WHERE {spec.pk} = {pk};")
        if gone:
            keys = ", ".join(pg_literal(spec.columns[spec.pk], k) for k in sorted(gone))
            deletes.insert(0, f"DELETE FROM {name} WHERE {spec.pk} IN ({keys});")
    guard = "DO $$ BEGIN " + " ".join(guards) + " END $$;"
    if not touched:
        return ["BEGIN;", guard, "COMMIT;"], summary
    tables = ", ".join(f"'{t}'" for t in touched)
    return [
        "BEGIN;",
        guard,
        _SAVE_UNIQUES.format(tables=tables),
        _RUN.format(col="drop_sql"),
        *(f"ALTER TABLE {t} DISABLE TRIGGER USER;" for t in touched),
        *deletes,
        *upserts,
        *deferred,
        _RUN.format(col="create_sql"),
        *(f"ALTER TABLE {t} ENABLE TRIGGER USER;" for t in touched),
        "COMMIT;",
    ], summary


def cmd_reverse(args: argparse.Namespace) -> None:
    freeze, current = read_export(Path(args.freeze)), read_export(Path(args.current))
    validate(freeze, ALL_TABLES)
    validate(current)
    statements, summary = reverse_sql(freeze, current)
    Path(args.out).write_text("\n".join(statements) + "\n", encoding="utf-8")
    for name, (changed, gone) in summary.items():
        if changed or gone:
            print(f"{name:24} upsert {changed:>6}  delete {gone:>6}")
    print(f"wrote {sum(changed + gone for changed, gone in summary.values())} row changes")


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def with_target(p: argparse.ArgumentParser) -> None:
        where = p.add_mutually_exclusive_group(required=True)
        where.add_argument("--local", action="store_true")
        where.add_argument("--remote", action="store_true")
        p.add_argument("--persist-to")

    p = sub.add_parser("check")
    p.add_argument("export")
    p.set_defaults(func=cmd_check)
    p = sub.add_parser("load")
    p.add_argument("export")
    with_target(p)
    p.set_defaults(func=cmd_load)
    p = sub.add_parser("readback")
    p.add_argument("out")
    with_target(p)
    p.set_defaults(func=cmd_readback)
    p = sub.add_parser("compare")
    p.add_argument("a")
    p.add_argument("b")
    p.set_defaults(func=cmd_compare)
    p = sub.add_parser("reverse")
    p.add_argument("freeze")
    p.add_argument("current")
    p.add_argument("out")
    p.set_defaults(func=cmd_reverse)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()

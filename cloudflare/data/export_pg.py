"""Export every public table of webwhen's Postgres as JSON lines, read-only.

Self-contained (stdlib + asyncpg) so it can be piped into the production API
pod, where it reads the pod's own database settings:

    kubectl exec -i deploy/torale-api -c api -- sh -c 'python - | gzip -c' \
        < export_pg.py > export.jsonl.gz

Compress in the pod: an uncompressed 16 MB stream through kubectl exec was cut
short in about 1 of 4 attempts with exit status 0; at 3 MB, 5 of 5 arrived.

Elsewhere, set DATABASE_URL. One REPEATABLE READ READ ONLY transaction covers
every table, so the export is a single consistent snapshot. Values keep their
types (timestamps with offsets, arrays as lists, jsonb as its text); the
canonical form is applied later by migrate.py, the same way for both engines.
The last line lists the row count of every table, so a cut-off stream is
caught rather than loaded.

apscheduler_jobs is exported without job_state (a pickled Job): only its id
and run time are needed, to check it against tasks.next_run.
"""

import asyncio
import json
import os
import sys
from datetime import datetime
from uuid import UUID

import asyncpg

SKIP_COLUMNS = {("apscheduler_jobs", "job_state")}


def _dsn() -> str:
    if url := os.environ.get("DATABASE_URL"):
        return url
    from webwhen.core.config import settings  # inside the API image only

    return settings.database_url


def _value(v):
    if isinstance(v, UUID):
        return str(v)
    if isinstance(v, datetime):
        if v.tzinfo is None:
            raise ValueError("timestamp without a time zone")
        return v.isoformat()
    return v


async def main() -> None:
    conn = await asyncpg.connect(_dsn())
    out = sys.stdout
    try:
        async with conn.transaction(isolation="repeatable_read", readonly=True):
            snapshot = await conn.fetchval("SELECT now()")
            meta = {
                "snapshot_at": snapshot.isoformat(),
                "database": await conn.fetchval("SELECT current_database()"),
                "server_version": await conn.fetchval("SHOW server_version"),
            }
            out.write(json.dumps({"meta": meta}) + "\n")
            columns = await conn.fetch(
                """
                SELECT c.table_name, c.column_name, c.udt_name
                FROM information_schema.columns c
                JOIN information_schema.tables t
                  ON t.table_schema = c.table_schema AND t.table_name = c.table_name
                WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
                ORDER BY c.table_name, c.ordinal_position
                """
            )
            tables: dict[str, dict[str, str]] = {}
            for c in columns:
                if (c["table_name"], c["column_name"]) not in SKIP_COLUMNS:
                    tables.setdefault(c["table_name"], {})[c["column_name"]] = c["udt_name"]
            counts: dict[str, int] = {}
            for table, cols in tables.items():
                out.write(json.dumps({"table": table, "columns": cols}) + "\n")
                counts[table] = 0
                select = ", ".join(f'"{c}"' for c in cols)
                async for row in conn.cursor(f'SELECT {select} FROM "{table}"'):
                    record = {k: _value(v) for k, v in row.items()}
                    out.write(
                        json.dumps({"table": table, "row": record}, ensure_ascii=False) + "\n"
                    )
                    counts[table] += 1
            # The reader refuses an export without this line, or whose counts differ:
            # a kubectl exec stream can be cut short and still exit 0.
            out.write(json.dumps({"end": {"rows": counts}}) + "\n")
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())

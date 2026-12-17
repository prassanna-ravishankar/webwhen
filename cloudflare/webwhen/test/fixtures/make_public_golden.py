"""Record the Python API's answers for the public routes, as golden files.

Loads public-seed.json (synthetic; JSON values in jsonb key order) into a Postgres at DATABASE_URL
(alembic head), then calls the running FastAPI app at BASE and writes
public-golden.json. Usage, from backend/:
  DATABASE_URL=... uv run python ../cloudflare/webwhen/test/fixtures/make_public_golden.py http://127.0.0.1:8766
"""

import asyncio
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

import asyncpg

HERE = Path(__file__).parent
SEED = json.loads((HERE / "public-seed.json").read_text())

T1, T2, T3 = (t["id"] for t in SEED["tasks"])
CASES = [
    ("GET", "/api/v1/public/tasks", None),
    ("GET", "/api/v1/public/tasks?sort_by=popular&limit=1", None),
    ("GET", "/api/v1/public/tasks?offset=5", None),
    ("GET", "/api/v1/public/tasks?sort_by=oldest", None),
    ("GET", "/api/v1/public/feed", None),
    ("GET", "/api/v1/public/feed?limit=0", None),
    ("GET", f"/api/v1/public/tasks/id/{T1}", None),
    ("GET", f"/api/v1/public/tasks/id/{T3}", None),
    ("GET", f"/tasks/{T1}/rss", None),
    ("GET", f"/tasks/{T2}/rss", None),
    ("GET", f"/tasks/{T3}/rss", None),
    ("GET", "/api/v1/templates/", None),
    ("GET", "/api/v1/templates/?category=Media", None),
    ("GET", "/api/v1/templates/d1000000-0000-4000-8000-000000000003", None),
    ("GET", "/api/v1/templates/d1000000-0000-4000-8000-000000000004", None),
    ("GET", "/public/stats", None),
    ("POST", "/public/waitlist", {"email": "New.Person@Example.COM"}),
    ("POST", "/public/waitlist", {"email": "new.person@example.com"}),
    ("POST", "/public/waitlist", {"email": "no-at-sign"}),
    ("POST", "/public/waitlist", {"email": "a@nodot"}),
    ("POST", "/public/waitlist", {}),
    ("POST", "/public/waitlist", {"email": "someone@example.test"}),
    ("GET", "/public/stats", None),
]


def literal(value, udt):
    if value is None:
        return "NULL"
    if udt == "bool":
        return "true" if value else "false"
    if udt in ("int4", "int8"):
        return str(int(value))
    if udt == "_text":
        items = json.loads(value)
        return "ARRAY[" + ",".join("'" + i.replace("'", "''") + "'" for i in items) + "]::text[]" if items else "ARRAY[]::text[]"
    text = "'" + str(value).replace("'", "''") + "'"
    return f"{text}::{udt}"


async def load():
    conn = await asyncpg.connect(os.environ["DATABASE_URL"])
    # Production has no updated_at trigger on tasks; the Alembic history does.
    await conn.execute("DROP TRIGGER IF EXISTS update_tasks_updated_at ON tasks")
    for table in ("users", "task_executions", "tasks", "task_templates", "waitlist"):
        await conn.execute(f"DELETE FROM {table}")
    for table in ("users", "tasks", "task_executions", "task_templates", "waitlist"):
        types = dict(
            await conn.fetch(
                "SELECT column_name, udt_name FROM information_schema.columns WHERE table_name = $1", table
            )
        )
        for row in SEED[table]:
            # tasks.last_execution_id points at an execution: set it after them.
            cols = [c for c in row if c != "last_execution_id"]
            values = ", ".join(literal(row[c], types[c]) for c in cols)
            await conn.execute(f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({values})")
    for row in SEED["tasks"]:
        if row["last_execution_id"]:
            await conn.execute(
                f"UPDATE tasks SET last_execution_id = '{row['last_execution_id']}' WHERE id = '{row['id']}'"
            )
    await conn.close()


def call(base, method, path, body):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method=method, headers={"Host": "api.webwhen.ai"})
    if data is not None:
        req.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.headers.get("content-type"), r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("content-type"), e.read().decode()


def main():
    base = sys.argv[1]
    asyncio.run(load())
    out = []
    for method, path, body in CASES:
        status, ctype, text = call(base, method, path, body)
        out.append({"method": method, "path": path, "body": body, "status": status, "content_type": ctype, "text": text})
    (HERE / "public-golden.json").write_text(json.dumps(out, indent=1) + "\n")
    print(len(out), "cases")


if __name__ == "__main__":
    main()

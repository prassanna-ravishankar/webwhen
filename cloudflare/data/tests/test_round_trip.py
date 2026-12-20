"""Postgres to D1 and back, end to end, on synthetic rows.

Needs Docker (a throwaway postgres:16) and wrangler in cloudflare/webwhen.
Skipped when Docker is not available. Every row here is invented.
"""

import asyncio
import json
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

import asyncpg
import pytest

from migrate import DATABASE, d1_query, read_export

HERE = Path(__file__).resolve().parent
DATA = HERE.parent
pytestmark = pytest.mark.skipif(shutil.which("docker") is None, reason="needs docker")


def _id(n: int) -> str:
    return str(uuid.UUID(int=n, version=4))


U1, U2, U3 = _id(1), _id(2), _id(3)
T1, T2, T3 = _id(11), _id(12), _id(13)
E1, E2, E3 = _id(21), _id(22), _id(23)
BIG_RESULT = json.dumps(
    {"evidence": ["x" * 200 for _ in range(150)], "score": 0.1000000000000000055511151231257827}
)

SEED = f"""
SET TIME ZONE 'Asia/Kolkata';
INSERT INTO alembic_version VALUES ('a9c4e2d817b6');
INSERT INTO users (id, clerk_user_id, email, verified_notification_emails, first_name, username,
                   webhook_enabled, created_at, updated_at)
VALUES ('{U1}', 'user_one', 'one@example.test', ARRAY['one@example.test', 'it''s@example.test'],
        'Zoë', 'zoe', true, '2026-01-02 03:04:05.123456+00', '2026-01-02 03:04:05.5+05:30'),
       ('{U2}', 'user_two', 'two@example.test', NULL,
        'drop me BEGIN TRANSACTION; keep COMMIT; end', NULL, false, now(), now()),
       ('{U3}', 'user_three', 'three@example.test', ARRAY[]::text[], 'O''Brien', NULL, NULL,
        now(), now());
INSERT INTO tasks (id, user_id, name, search_query, condition_description, last_known_state,
                   notification_channels, notifications, state, is_public, next_run, context,
                   attached_connector_slugs, created_at)
VALUES ('{T1}', '{U1}', 'Launch date', 'when is it', 'date announced',
        '{{"b": [1, 2.50, {{"z": null}}], "a": "naïve \\"quoted\\""}}',
        ARRAY['email', 'webhook'], '[{{"type": "email"}}]', 'active', true,
        '2026-12-20 09:07:00.000001+00', NULL, ARRAY['notion'], '2026-01-03 00:00:00+00'),
       ('{T2}', '{U1}', 'Forked', NULL, NULL, 'null', ARRAY['email'], '[]', 'paused', false, NULL,
        '{{"k": "v"}}', ARRAY[]::text[], now()),
       ('{T3}', '{U2}', 'Price', 'q', 'c', NULL, NULL, '[]', 'completed', false,
        '2026-12-21 10:00:00+00', NULL, ARRAY[]::text[], now());
UPDATE tasks SET forked_from_task_id = '{T1}' WHERE id = '{T2}';
INSERT INTO task_executions (id, task_id, status, started_at, completed_at, result,
                             grounding_sources, notification, retry_count, error_category)
VALUES ('{E1}', '{T1}', 'success', '2026-12-13 09:07:00.5+00', '2026-12-13 09:08:01+00',
        '{BIG_RESULT}', '[{{"url": "https://example.test/a"}}]', 'It happened.', 0, NULL),
       ('{E2}', '{T1}', 'failed', now(), now(), NULL, NULL, NULL, 2, 'timeout'),
       ('{E3}', '{T3}', 'success', now(), now(), '{{}}', '[]', NULL, 0, NULL);
UPDATE tasks SET last_execution_id = '{E1}' WHERE id = '{T1}';
INSERT INTO notification_sends (user_id, task_id, recipient_email, notification_type,
                                execution_id, status)
VALUES ('{U1}', '{T1}', 'one@example.test', 'condition_met', '{E1}', 'success'),
       ('{U2}', NULL, 'two@example.test', 'verification', NULL, 'skipped');
INSERT INTO webhook_deliveries (task_id, execution_id, webhook_url, payload, attempt_number,
                                config_hash, lease_token, leased_until)
VALUES ('{T1}', '{E1}', 'https://hooks.example.test/x', '{{"event": "task.condition_met"}}', 2,
        'abc', '{_id(99)}', now());
INSERT INTO task_templates (name, description, category, search_query, condition_description)
VALUES ('Template', 'Desc', 'cat', 'q', 'c');
INSERT INTO api_keys (user_id, key_prefix, key_hash, name)
VALUES ('{U1}', 'sk_abc', '$2b$12$synthetic', 'cli');
INSERT INTO waitlist (email, status) VALUES ('wait@example.test', 'invited');
INSERT INTO email_verifications (user_id, email, verification_code, expires_at)
VALUES ('{U3}', 'new@example.test', '123456', now() + interval '15 minutes');
INSERT INTO reserved_usernames VALUES ('admin'), ('webwhen');
INSERT INTO user_connectors (user_id, toolkit_slug, status) VALUES ('{U1}', 'notion', 'ACTIVE');
INSERT INTO memory_hygiene_runs (mode, roster_size, kept, counts, removed)
VALUES ('dryrun', 3, 2, '{{"gone": 1}}', '[]');
INSERT INTO apscheduler_jobs VALUES
  ('task-{T1}', extract(epoch FROM timestamptz '2026-12-20 09:07:00.000001+00'), '\\x00'),
  ('sync-task-jobs', 1900000000, '\\x00');
"""


@pytest.fixture(scope="module")
def postgres():
    name = f"webwhen-data-test-{uuid.uuid4().hex[:8]}"
    subprocess.run(
        ["docker", "run", "-d", "--rm", "--name", name, "-e", "POSTGRES_PASSWORD=test",
         "-p", "127.0.0.1::5432", "postgres:16"],
        check=True, capture_output=True,
    )  # fmt: skip
    try:
        port = (
            subprocess.run(
                ["docker", "port", name, "5432"], check=True, capture_output=True, text=True
            )
            .stdout.split(":")[-1]
            .strip()
        )
        dsn = f"postgresql://postgres:test@127.0.0.1:{port}/postgres"
        asyncio.run(_wait_and_seed(dsn))
        yield dsn
    finally:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True)


async def _wait_and_seed(dsn: str) -> None:
    for _ in range(60):
        try:
            conn = await asyncpg.connect(dsn)
            break
        except (OSError, asyncpg.CannotConnectNowError):
            time.sleep(0.5)
    else:
        raise RuntimeError("postgres did not start")
    try:
        await conn.execute((HERE / "pg_schema.sql").read_text())
        await conn.execute(SEED)
    finally:
        await conn.close()


def _export(dsn: str, out: Path) -> None:
    with out.open("w") as f:
        subprocess.run(
            [sys.executable, str(DATA / "export_pg.py")],
            check=True, stdout=f, env={"DATABASE_URL": dsn, "PATH": "/usr/bin:/bin"},
        )  # fmt: skip


def _migrate(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(DATA / "migrate.py"), *args],
        cwd=DATA, capture_output=True, text=True,
    )  # fmt: skip


def test_round_trip(postgres, tmp_path):
    d1 = tmp_path / "d1"
    local = ["--local", "--persist-to", str(d1)]
    target = local[:]

    _export(postgres, tmp_path / "pg.jsonl")
    check = _migrate("check", str(tmp_path / "pg.jsonl"))
    assert check.returncode == 0, check.stderr
    assert "disagrees with next_run: 0" in check.stdout

    load = _migrate("load", str(tmp_path / "pg.jsonl"), *local)
    assert load.returncode == 0, load.stderr
    again = _migrate("load", str(tmp_path / "pg.jsonl"), *local)
    assert again.returncode != 0 and "already holds data" in again.stderr

    assert _migrate("readback", str(tmp_path / "d1.jsonl"), *local).returncode == 0
    same = _migrate("compare", str(tmp_path / "pg.jsonl"), str(tmp_path / "d1.jsonl"))
    assert same.returncode == 0, same.stdout
    assert "all tables equal" in same.stdout
    # Matching checksums are not enough if both sides collapse the same way.
    stored = f"SELECT last_known_state AS v FROM tasks WHERE id = '{T2}'"
    assert d1_query(target, stored) == [{"v": "null"}], "JSON null must not load as SQL NULL"

    # What users would do on Cloudflare after the cutover.
    for sql in (
        "UPDATE webhook_deliveries SET delivered_at = '2026-12-20T10:00:00.000000Z'",
        # A rename, then a new watch taking the old name: its id sorts first, so a
        # rollback that upserts in key order meets the old name still in place.
        f"UPDATE tasks SET state = 'paused', next_run = NULL, name = 'Renamed' WHERE id = '{T1}'",
        f"INSERT INTO tasks (id, user_id, name) VALUES ('{_id(5)}', '{U1}', 'Launch date')",
        # Numbers as JSON.stringify writes them.
        f"INSERT INTO task_executions (id, task_id, status, result) "
        f"VALUES ('{_id(24)}', '{T1}', 'success', '{{\"n\":1.50,\"e\":1e-7,\"m\":-0}}')",
        # Postgres's trigger would overwrite this updated_at during a rollback.
        "UPDATE user_connectors SET status = 'EXPIRED', updated_at = '2027-01-01T00:00:00.000000Z'",
        "INSERT INTO waitlist (email) VALUES ('later@example.test')",
        # D1-only columns: filled on Cloudflare, never carried back.
        f"UPDATE tasks SET agent_notes = 'From mem0: synthetic.' WHERE id = '{T1}'",
        "INSERT INTO notification_sends "
        "(user_id, task_id, recipient_email, notification_type, provider_message_id) "
        f"VALUES ('{U1}', '{T1}', 'u1@example.test', 'email', 'synthetic-message-id')",
        f"DELETE FROM tasks WHERE id = '{T3}'",
        "DELETE FROM reserved_usernames WHERE username = 'admin'",
        "INSERT INTO reserved_usernames (username) VALUES ('support')",
    ):
        d1_query(target, sql)
    assert d1_query(target, f"SELECT count(*) AS n FROM task_executions WHERE id = '{E3}'") == [
        {"n": 0}
    ], "deleting a task cascades to its executions"
    assert _migrate("readback", str(tmp_path / "d1-after.jsonl"), *local).returncode == 0
    moved = _migrate("compare", str(tmp_path / "pg.jsonl"), str(tmp_path / "d1-after.jsonl"))
    assert moved.returncode == 1 and "DIFFERENT" in moved.stdout

    rev = _migrate(
        "reverse", str(tmp_path / "pg.jsonl"), str(tmp_path / "d1-after.jsonl"),
        str(tmp_path / "rollback.sql"),
    )  # fmt: skip
    assert rev.returncode == 0, rev.stderr
    asyncio.run(_apply(postgres, (tmp_path / "rollback.sql").read_text()))
    _export(postgres, tmp_path / "pg-after.jsonl")
    jobs = read_export(tmp_path / "pg-after.jsonl").rows["apscheduler_jobs"]
    assert [job["id"] for job in jobs] == ["sync-task-jobs"]
    back = _migrate("compare", str(tmp_path / "pg-after.jsonl"), str(tmp_path / "d1-after.jsonl"))
    assert back.returncode == 0, back.stdout

    # Postgres no longer matches the freeze export, so the same rollback refuses to run.
    with pytest.raises(asyncpg.RaiseError, match="row count differs from the freeze export"):
        asyncio.run(_apply(postgres, (tmp_path / "rollback.sql").read_text()))


async def _apply(dsn: str, sql: str) -> None:
    conn = await asyncpg.connect(dsn)
    try:
        await conn.execute(sql)
    finally:
        await conn.close()


def test_output_never_contains_row_values(postgres, tmp_path):
    _export(postgres, tmp_path / "pg.jsonl")
    out = _migrate("check", str(tmp_path / "pg.jsonl")).stdout
    export = read_export(tmp_path / "pg.jsonl")
    for row in export.rows["users"]:
        assert row["email"] not in out and row["clerk_user_id"] not in out
    assert DATABASE == "webwhen"

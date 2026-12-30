"""Opt-in SQL proof against a disposable sandbox, never an application database.

Run with WEBWHEN_WEBHOOK_SANDBOX_DSN targeting the owned throwaway container.
Uses minimal tables/index directly; does not import or execute Alembic migrations.
Also runs as a standalone unittest script in the network-isolated test container.
"""

import asyncio
import os
import unittest
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, patch
from urllib.parse import urlparse
from uuid import uuid4

import asyncpg

from webwhen.core.config import settings
from webwhen.core.database import Database
from webwhen.notifications.webhook import SHADOW_NOT_SENT, WebhookDeliveryService
from webwhen.repositories.webhook import WebhookRepository
from webwhen.scheduler import webhook_retries

SANDBOX_DSN = os.environ.get("WEBWHEN_WEBHOOK_SANDBOX_DSN")


@unittest.skipUnless(SANDBOX_DSN, "disposable webhook PostgreSQL sandbox not requested")
class WebhookPostgresTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        target = urlparse(SANDBOX_DSN)
        assert target.hostname in {"127.0.0.1", "localhost", "webwhen-webhook-retry-407-test"}
        assert target.path == "/webhook_retry_sandbox"
        assert target.username == "postgres" and target.password is None
        self.schema = "webhook_test_" + uuid4().hex
        self.admin = await asyncpg.connect(SANDBOX_DSN, command_timeout=5)
        await self.admin.execute(f'CREATE SCHEMA "{self.schema}"')
        self.addAsyncCleanup(self.cleanup)
        self.db = Database()
        self.db.pool = await asyncpg.create_pool(
            SANDBOX_DSN,
            min_size=1,
            max_size=4,
            command_timeout=5,
            server_settings={"search_path": self.schema},
        )
        # Same relevant types/nullability/index predicate as the proposed schema;
        # deliberately not a migration execution or production snapshot.
        await self.db.execute("""
            CREATE TABLE tasks (id UUID PRIMARY KEY);
            CREATE TABLE task_executions (id UUID PRIMARY KEY);
            CREATE TABLE webhook_deliveries (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                execution_id UUID REFERENCES task_executions(id) ON DELETE CASCADE,
                webhook_url TEXT NOT NULL,
                payload JSONB NOT NULL,
                signature TEXT,
                http_status INTEGER,
                response_body TEXT,
                attempt_number INTEGER NOT NULL DEFAULT 1,
                delivered_at TIMESTAMPTZ,
                failed_at TIMESTAMPTZ,
                error_message TEXT,
                next_retry_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                config_hash TEXT,
                lease_token UUID,
                leased_until TIMESTAMPTZ
            );
            CREATE UNIQUE INDEX idx_webhook_deliveries_managed_execution
            ON webhook_deliveries(execution_id) WHERE config_hash IS NOT NULL;
        """)
        self.repository = WebhookRepository(self.db)
        self.task_id, self.execution_id = uuid4(), uuid4()
        await self.db.execute("INSERT INTO tasks VALUES ($1)", self.task_id)
        await self.db.execute("INSERT INTO task_executions VALUES ($1)", self.execution_id)

    async def cleanup(self):
        if hasattr(self, "db") and self.db.pool:
            await self.db.disconnect()
        await self.admin.execute(f'DROP SCHEMA "{self.schema}" CASCADE')
        await self.admin.close()

    async def enqueue(self, execution_id=None, payload='{"id":"sandbox-event"}'):
        return await self.repository.enqueue(
            self.task_id,
            execution_id or self.execution_id,
            "https://receiver.example/webhook",
            payload,
            "sandbox-config-hash",
        )

    async def test_concurrent_enqueue_keeps_one_immutable_event(self):
        first = await self.enqueue()
        rows = await asyncio.gather(*(self.enqueue(payload='{"id":"different"}') for _ in range(8)))
        assert all(row["id"] == first["id"] for row in rows)
        assert all(row["payload"] == first["payload"] for row in rows)
        assert await self.db.fetch_val("SELECT COUNT(*) FROM webhook_deliveries") == 1

    async def test_concurrent_claimers_get_only_one_claim(self):
        row = await self.enqueue()
        claims = await asyncio.gather(*(self.repository.claim() for _ in range(8)))
        claimed = [claim for claim in claims if claim is not None]
        assert len(claimed) == 1 and claimed[0]["id"] == row["id"]
        assert claimed[0]["attempt_number"] == 1
        assert claimed[0]["lease_token"] is not None
        assert await self.repository.claim(row["id"]) is None

    async def test_locked_row_is_skipped(self):
        first = await self.enqueue()
        second_execution = uuid4()
        await self.db.execute("INSERT INTO task_executions VALUES ($1)", second_execution)
        second = await self.enqueue(second_execution)
        async with self.db.acquire() as connection, connection.transaction():
            await connection.fetchrow(
                "SELECT id FROM webhook_deliveries WHERE id = $1 FOR UPDATE", first["id"]
            )
            claim = await asyncio.wait_for(self.repository.claim(), timeout=2)
            assert claim["id"] == second["id"]

    async def test_expired_claim_recovers_and_fences_old_completion(self):
        row = await self.enqueue()
        old = await self.repository.claim(row["id"])
        await self.db.execute(
            """UPDATE webhook_deliveries SET leased_until = NOW() - INTERVAL '1 second',
               next_retry_at = NOW() - INTERVAL '1 second' WHERE id = $1""",
            row["id"],
        )
        new = await self.repository.claim(row["id"])
        assert new["attempt_number"] == 2 and new["lease_token"] != old["lease_token"]
        assert not await self.repository.finish(old, success=True, http_status=200)
        due = datetime.now(UTC) + timedelta(minutes=5)
        assert await self.repository.finish(new, success=False, error="sandbox", next_retry_at=due)
        saved = await self.db.fetch_one("SELECT * FROM webhook_deliveries WHERE id=$1", row["id"])
        assert saved["next_retry_at"] == due and saved["leased_until"] is None
        assert saved["failed_at"] is None and saved["error_message"] == "sandbox"

    async def test_claim_crash_fallback_backoffs_and_exhaustion(self):
        row = await self.enqueue()
        for attempt, delay in [(1, 60), (2, 300), (3, 900), (4, None)]:
            claim = await self.repository.claim(row["id"])
            assert claim["attempt_number"] == attempt
            if delay is None:
                assert claim["next_retry_at"] is None
            else:
                # Both values use statement transaction NOW(), so exact SQL arithmetic.
                assert claim["next_retry_at"] - claim["leased_until"] == timedelta(
                    seconds=delay - 60
                )
            # Crash recovery must also wait for backoff, not just lease expiry.
            await self.db.execute(
                "UPDATE webhook_deliveries SET leased_until=NOW()-INTERVAL '1 second' WHERE id=$1",
                row["id"],
            )
            assert await self.repository.claim(row["id"]) is None
            if delay is not None:
                await self.db.execute(
                    "UPDATE webhook_deliveries SET next_retry_at=NOW()-INTERVAL '1 second' WHERE id=$1",
                    row["id"],
                )
        await self.repository.expire_exhausted()
        saved = await self.db.fetch_one("SELECT * FROM webhook_deliveries WHERE id=$1", row["id"])
        assert saved["failed_at"] is not None and saved["lease_token"] is None
        assert saved["next_retry_at"] is None and saved["attempt_number"] == 4
        assert not await self.repository.finish(claim, success=True)
        assert await self.repository.claim() is None

    async def test_success_clears_due_error_and_terminal_rows_are_not_claimed(self):
        row = await self.enqueue()
        claim = await self.repository.claim(row["id"])
        assert await self.repository.finish(claim, success=True, http_status=204, signature="new")
        saved = await self.db.fetch_one("SELECT * FROM webhook_deliveries WHERE id=$1", row["id"])
        assert saved["delivered_at"] is not None and saved["failed_at"] is None
        assert saved["next_retry_at"] is None and saved["error_message"] is None
        assert saved["http_status"] == 204 and saved["signature"] == "new"
        assert await self.repository.claim() is None

    async def test_shadow_sweep_closes_due_rows_without_posting(self):
        row = await self.enqueue()
        deliver = AsyncMock()
        with (
            patch.object(settings, "webwhen_shadow", True),
            patch.object(webhook_retries, "db", self.db),
            patch.object(WebhookDeliveryService, "deliver", deliver),
        ):
            await webhook_retries.retry_webhook_deliveries()
            await webhook_retries.retry_webhook_deliveries()

        deliver.assert_not_awaited()
        saved = await self.db.fetch_one("SELECT * FROM webhook_deliveries WHERE id=$1", row["id"])
        assert saved["failed_at"] is not None and saved["delivered_at"] is None
        assert saved["next_retry_at"] is None and saved["lease_token"] is None
        assert saved["error_message"] == SHADOW_NOT_SENT and saved["attempt_number"] == 1
        assert await self.repository.claim() is None

    async def test_failed_completion_is_terminal_without_next_retry(self):
        row = await self.enqueue()
        claim = await self.repository.claim(row["id"])
        assert await self.repository.finish(claim, success=False, error="configuration changed")
        saved = await self.db.fetch_one("SELECT * FROM webhook_deliveries WHERE id=$1", row["id"])
        assert saved["failed_at"] is not None and saved["next_retry_at"] is None
        assert await self.repository.claim() is None

    async def test_legacy_duplicates_are_unchanged_and_never_claimed(self):
        for _ in range(2):
            await self.db.execute(
                """INSERT INTO webhook_deliveries
                (task_id, execution_id, webhook_url, payload, signature, next_retry_at)
                VALUES ($1, $2, 'https://legacy.example', '{}', 'legacy', NOW())""",
                self.task_id,
                self.execution_id,
            )
        before = await self.db.fetch_all("SELECT * FROM webhook_deliveries ORDER BY id")
        assert await self.repository.claim() is None
        await self.repository.expire_exhausted()
        assert await self.db.fetch_all("SELECT * FROM webhook_deliveries ORDER BY id") == before
        managed = await self.enqueue()
        assert managed["config_hash"] is not None
        assert await self.db.fetch_val("SELECT COUNT(*) FROM webhook_deliveries") == 3
        assert (await self.repository.claim())["id"] == managed["id"]

    async def test_task_delete_cascades_without_resurrection(self):
        row = await self.enqueue()
        claim = await self.repository.claim(row["id"])
        await self.db.execute("DELETE FROM tasks WHERE id=$1", self.task_id)
        assert not await self.repository.finish(claim, success=True)
        assert await self.repository.claim() is None
        assert await self.db.fetch_val("SELECT COUNT(*) FROM webhook_deliveries") == 0


if __name__ == "__main__":
    unittest.main(verbosity=2)

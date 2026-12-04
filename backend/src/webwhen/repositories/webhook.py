"""Durable webhook deliveries, using the actual webhook_deliveries schema."""

from datetime import datetime
from uuid import UUID, uuid4

from webwhen.core.database import Database

MAX_ATTEMPTS = 4
LEASE_SECONDS = 60


class WebhookRepository:
    def __init__(self, db: Database):
        self.db = db

    async def enqueue(
        self, task_id: UUID, execution_id: UUID, webhook_url: str, payload: str, config_hash: str
    ) -> dict:
        """Persist before POST; repeat notification calls retain the original event."""
        return await self.db.fetch_one(
            """
            INSERT INTO webhook_deliveries
                (task_id, execution_id, webhook_url, payload, config_hash,
                 attempt_number, next_retry_at)
            VALUES ($1, $2, $3, $4, $5, 0, NOW())
            ON CONFLICT (execution_id) WHERE config_hash IS NOT NULL
            DO UPDATE SET execution_id = EXCLUDED.execution_id
            RETURNING *
            """,
            task_id,
            execution_id,
            webhook_url,
            payload,
            config_hash,
        )

    async def claim(self, delivery_id: UUID | None = None) -> dict | None:
        """Commit one bounded attempt before HTTP, across pods/leader changes.

        Claim immediately before each send, not a batch that could expire while
        waiting. next_retry_at is a crash fallback; normal failure reschedules
        from completion. A dead final attempt is handled by expire_exhausted.
        """
        return await self.db.fetch_one(
            """
            WITH candidate AS (
                SELECT id FROM webhook_deliveries
                WHERE config_hash IS NOT NULL
                  AND delivered_at IS NULL AND failed_at IS NULL
                  AND next_retry_at <= NOW()
                  AND (leased_until IS NULL OR leased_until <= NOW())
                  AND attempt_number < $1
                  AND ($2::uuid IS NULL OR id = $2)
                ORDER BY next_retry_at, id
                FOR UPDATE SKIP LOCKED
                LIMIT 1
            )
            UPDATE webhook_deliveries d
            SET attempt_number = d.attempt_number + 1,
                lease_token = $3,
                leased_until = NOW() + make_interval(secs => $4),
                next_retry_at = CASE d.attempt_number
                    WHEN 0 THEN NOW() + INTERVAL '60 seconds'
                    WHEN 1 THEN NOW() + INTERVAL '300 seconds'
                    WHEN 2 THEN NOW() + INTERVAL '900 seconds'
                    ELSE NULL END,
                http_status = NULL, error_message = NULL, signature = NULL
            FROM candidate WHERE d.id = candidate.id
            RETURNING d.*
            """,
            MAX_ATTEMPTS,
            delivery_id,
            uuid4(),
            LEASE_SECONDS,
        )

    async def finish(
        self,
        delivery: dict,
        *,
        success: bool,
        http_status: int | None = None,
        error: str | None = None,
        signature: str | None = None,
        next_retry_at: datetime | None = None,
    ) -> bool:
        """Only the current claim can complete; None explicitly clears due time."""
        row = await self.db.fetch_one(
            """
            UPDATE webhook_deliveries
            SET http_status = $3, error_message = $4, signature = $5,
                delivered_at = CASE WHEN $6 THEN NOW() ELSE NULL END,
                failed_at = CASE WHEN NOT $6 AND $7::timestamptz IS NULL
                                 THEN NOW() ELSE NULL END,
                next_retry_at = $7, lease_token = NULL, leased_until = NULL
            WHERE id = $1 AND lease_token = $2
              AND delivered_at IS NULL AND failed_at IS NULL
            RETURNING id
            """,
            delivery["id"],
            delivery["lease_token"],
            http_status,
            None if success else error,
            signature,
            success,
            None if success else next_retry_at,
        )
        return row is not None

    async def expire_exhausted(self) -> None:
        """A crashed fourth claim must not leave a delivery pending forever."""
        await self.db.execute(
            """
            UPDATE webhook_deliveries
            SET failed_at = NOW(), next_retry_at = NULL,
                lease_token = NULL, leased_until = NULL,
                error_message = 'Final delivery attempt expired; outcome unknown'
            WHERE config_hash IS NOT NULL
              AND delivered_at IS NULL AND failed_at IS NULL
              AND attempt_number >= $1 AND leased_until <= NOW()
            """,
            MAX_ATTEMPTS,
        )

    async def find_by_task(self, task_id: UUID, limit: int = 50, offset: int = 0) -> list[dict]:
        return await self.db.fetch_all(
            """
            SELECT * FROM webhook_deliveries WHERE task_id = $1
            ORDER BY created_at DESC LIMIT $2 OFFSET $3
            """,
            task_id,
            limit,
            offset,
        )

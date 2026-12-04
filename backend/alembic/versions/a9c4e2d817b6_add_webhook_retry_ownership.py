"""Add durable ownership for new webhook deliveries; leave legacy rows unmanaged.

Revision ID: a9c4e2d817b6
Revises: e3b9d1f7a2c4
"""

from alembic import op

revision = "a9c4e2d817b6"
down_revision = "e3b9d1f7a2c4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        ALTER TABLE webhook_deliveries
            ADD COLUMN config_hash TEXT,
            ADD COLUMN lease_token UUID,
            ADD COLUMN leased_until TIMESTAMPTZ,
            ALTER COLUMN signature DROP NOT NULL
    """)
    # NULL hashes are historical/old-writer rows: never auto-enroll them in retries.
    op.execute("""
        CREATE UNIQUE INDEX idx_webhook_deliveries_managed_execution
        ON webhook_deliveries(execution_id) WHERE config_hash IS NOT NULL
    """)


def downgrade() -> None:
    # Stop workers and remove the persisted retry job before downgrading.
    # Preserve queued history while restoring the old signature constraint.
    op.execute("UPDATE webhook_deliveries SET signature = '' WHERE signature IS NULL")
    op.execute("DROP INDEX idx_webhook_deliveries_managed_execution")
    op.execute("""
        ALTER TABLE webhook_deliveries
            ALTER COLUMN signature SET NOT NULL,
            DROP COLUMN leased_until,
            DROP COLUMN lease_token,
            DROP COLUMN config_hash
    """)

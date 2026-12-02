"""add_memory_hygiene_runs

Revision ID: d7a1c3e5f9b2
Revises: c5e8f9d23b41
Create Date: 2026-12-02 00:00:00.000000

"""

from collections.abc import Sequence

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "d7a1c3e5f9b2"
down_revision: str | Sequence[str] | None = "c5e8f9d23b41"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # One row per weekly memory-hygiene run: the plan's full removed records are
    # stored before anything is deleted, so a run can be restored from its row.
    op.execute(
        """
        CREATE TABLE memory_hygiene_runs (
            id BIGSERIAL PRIMARY KEY,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            mode TEXT NOT NULL,
            roster_size INTEGER NOT NULL,
            kept INTEGER NOT NULL,
            counts JSONB NOT NULL,
            removed JSONB NOT NULL,
            deleted INTEGER,
            applied_at TIMESTAMP WITH TIME ZONE
        )
        """
    )


def downgrade() -> None:
    op.execute("DROP TABLE memory_hygiene_runs")

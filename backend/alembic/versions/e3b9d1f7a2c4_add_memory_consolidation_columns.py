"""add_memory_consolidation_columns

Revision ID: e3b9d1f7a2c4
Revises: d7a1c3e5f9b2
Create Date: 2026-12-02 12:00:00.000000

"""

from collections.abc import Sequence

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e3b9d1f7a2c4"
down_revision: str | Sequence[str] | None = "d7a1c3e5f9b2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Consolidation: the summaries planned per watch (their originals are in removed
    # with rule "consolidate"), the watches whose consolidation failed, and how many
    # watches were consolidated when applied.
    op.execute(
        """
        ALTER TABLE memory_hygiene_runs
            ADD COLUMN consolidations JSONB NOT NULL DEFAULT '[]'::jsonb,
            ADD COLUMN consolidate_failed JSONB NOT NULL DEFAULT '[]'::jsonb,
            ADD COLUMN consolidated INTEGER
        """
    )


def downgrade() -> None:
    op.execute(
        """
        ALTER TABLE memory_hygiene_runs
            DROP COLUMN consolidations,
            DROP COLUMN consolidate_failed,
            DROP COLUMN consolidated
        """
    )

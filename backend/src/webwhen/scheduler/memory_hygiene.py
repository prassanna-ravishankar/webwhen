"""Weekly watch-memory hygiene, after the Sunday research run.

The agent owns mem0 and picks removals (see torale-agent/hygiene.py); this job
owns the roster and the export. Order: plan, store the plan's full records as an
export row, then (mode "on" only) delete exactly the ids in that stored row.
"""

import json
import logging

from webwhen.core.config import settings
from webwhen.core.database import db
from webwhen.scheduler.agent import call_hygiene_agent
from webwhen.utils.jsonb import parse_jsonb

logger = logging.getLogger(__name__)

# Completed watches keep their memories this long, in case the user restarts them.
COMPLETED_KEEP_DAYS = 30
EXPORT_KEEP_DAYS = 30
# Rules whose removals mode "on" deletes. "cap" is planned and logged only, until
# consolidating over-cap notes into summaries replaces deleting them.
APPLIED_RULES = frozenset({"gone", "dated", "repeat"})


async def build_roster() -> list[dict[str, str]]:
    """Watches whose memories stay: active, paused, and completed in the last 30 days."""
    rows = await db.fetch_all(
        """
        SELECT id::text AS task_id, user_id::text AS user_id FROM tasks
        WHERE state <> 'completed' OR updated_at > now() - make_interval(days => $1)
        ORDER BY created_at
        """,
        COMPLETED_KEEP_DAYS,
    )
    return [dict(row) for row in rows]


async def run_memory_hygiene() -> None:
    """Plan watch-memory removals, export them, and delete them when the mode is on."""
    mode = settings.memory_hygiene
    if mode == "off":
        return
    roster = await build_roster()
    previous = await db.fetch_val(
        "SELECT roster_size FROM memory_hygiene_runs ORDER BY created_at DESC LIMIT 1"
    )
    # Every prod user, so the agent never treats another environment's memories as gone.
    user_ids = [row["id"] for row in await db.fetch_all("SELECT id::text AS id FROM users")]
    plan = await call_hygiene_agent(
        {
            "mode": "hygiene_plan",
            "roster": roster,
            "previous_roster_size": previous or 0,
            "user_ids": user_ids,
        }
    )
    run_id = await db.fetch_val(
        """
        INSERT INTO memory_hygiene_runs (mode, roster_size, kept, counts, removed)
        VALUES ($1, $2, $3, $4::jsonb, $5::jsonb) RETURNING id
        """,
        mode,
        plan["roster_size"],
        plan["kept"],
        json.dumps(plan["counts"]),
        json.dumps(plan["removals"]),
    )
    logger.info(
        "Memory hygiene %s planned: %s removals %s, %s kept",
        mode,
        len(plan["removals"]),
        plan["counts"],
        plan["kept"],
    )
    if mode == "on":
        await apply_run(run_id)
    await db.execute(
        "DELETE FROM memory_hygiene_runs WHERE created_at < now() - make_interval(days => $1)",
        EXPORT_KEEP_DAYS,
    )


async def apply_run(run_id: int) -> None:
    """Delete the memories exported in a stored run, and nothing else.

    Only APPLIED_RULES removals go. Memories of watches that came back into the
    roster since planning are skipped.
    """
    removed = parse_jsonb(
        await db.fetch_val("SELECT removed FROM memory_hygiene_runs WHERE id = $1", run_id),
        "removed",
        list,
        [],
    )
    # A watch created or restarted while planning is live again: keep its memories.
    live = {watch["task_id"] for watch in await build_roster()}
    memory_ids = [
        m["id"]
        for m in (removed if isinstance(removed, list) else [])
        if isinstance(m, dict)
        and m.get("rule") in APPLIED_RULES
        and not (m.get("rule") == "gone" and m.get("app_id") in live)
    ]
    if not memory_ids:
        return
    result = await call_hygiene_agent({"mode": "hygiene_apply", "memory_ids": memory_ids})
    await db.execute(
        "UPDATE memory_hygiene_runs SET deleted = $1, applied_at = now() WHERE id = $2",
        result["deleted"],
        run_id,
    )
    logger.info("Memory hygiene deleted %s memories from run %s", result["deleted"], run_id)

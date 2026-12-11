"""Weekly watch-memory hygiene, after the Sunday research run.

The agent owns mem0 and picks removals (see torale-agent/hygiene.py); this job
owns the roster and the export. Order: plan, store the plan's full records as an
export row, then (mode "on" only) delete exactly the ids in that stored row.

Consolidation has its own mode. When not off, planning rewrites each over-cap
watch's lowest-ranked notes into a few summaries, stored in the row next to the
originals (rule "consolidate"). Only with both modes on does applying add the
summaries and then delete those originals.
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
# Rules whose removals mode "on" deletes directly. "cap" is planned and logged only;
# "consolidate" originals go only after their summaries are stored.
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
    if mode == "off" or settings.webwhen_shadow:
        return
    roster = await build_roster()
    last = await db.fetch_one(
        "SELECT roster_size, consolidate_failed FROM memory_hygiene_runs "
        "ORDER BY created_at DESC LIMIT 1"
    )
    previous = last["roster_size"] if last else None
    # Watches that failed to consolidate on the same notes are not retried.
    previous_failures = (
        parse_jsonb(last["consolidate_failed"], "consolidate_failed", list, []) if last else []
    )
    # Every prod user, so the agent never treats another environment's memories as gone.
    user_ids = [row["id"] for row in await db.fetch_all("SELECT id::text AS id FROM users")]
    plan = await call_hygiene_agent(
        {
            "mode": "hygiene_plan",
            "roster": roster,
            "previous_roster_size": previous or 0,
            "user_ids": user_ids,
            "consolidate": settings.memory_consolidation != "off",
            "previous_failures": previous_failures,
        }
    )
    run_id = await db.fetch_val(
        """
        INSERT INTO memory_hygiene_runs
            (mode, roster_size, kept, counts, removed, consolidations, consolidate_failed)
        VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb) RETURNING id
        """,
        mode,
        plan["roster_size"],
        plan["kept"],
        json.dumps(plan["counts"]),
        json.dumps(plan["removals"]),
        json.dumps(plan.get("consolidations", [])),
        json.dumps(plan.get("consolidate_failed", [])),
    )
    logger.info(
        "Memory hygiene %s planned: %s removals %s, %s kept, %s watches to consolidate, %s failed",
        mode,
        len(plan["removals"]),
        plan["counts"],
        plan["kept"],
        len(plan.get("consolidations", [])),
        len(plan.get("consolidate_failed", [])),
    )
    if mode == "on":
        await apply_run(run_id)
    await db.execute(
        "DELETE FROM memory_hygiene_runs WHERE created_at < now() - make_interval(days => $1)",
        EXPORT_KEEP_DAYS,
    )


async def apply_run(run_id: int) -> None:
    """Apply a stored run: its consolidations, then its deletes, and nothing else.

    Only APPLIED_RULES removals go directly. Memories of watches that came back into
    the roster since planning are skipped, and so are consolidations of watches that
    left it. Consolidations apply only when memory_consolidation is on.
    """
    row = await db.fetch_one(
        "SELECT removed, consolidations FROM memory_hygiene_runs WHERE id = $1", run_id
    )
    removed = parse_jsonb(row["removed"], "removed", list, []) if row else []
    planned = parse_jsonb(row["consolidations"], "consolidations", list, []) if row else []
    # A watch created or restarted while planning is live again: keep its memories.
    live = {watch["task_id"] for watch in await build_roster()}
    memory_ids = [
        m["id"]
        for m in (removed if isinstance(removed, list) else [])
        if isinstance(m, dict)
        and m.get("rule") in APPLIED_RULES
        and not (m.get("rule") == "gone" and m.get("app_id") in live)
    ]
    consolidations = (
        [c for c in planned if isinstance(c, dict) and c.get("app_id") in live]
        if settings.memory_consolidation == "on" and isinstance(planned, list)
        else []
    )
    if not memory_ids and not consolidations:
        return
    result = await call_hygiene_agent(
        {
            "mode": "hygiene_apply",
            "memory_ids": memory_ids,
            "consolidations": consolidations,
            "run_id": run_id,
        }
    )
    await db.execute(
        """
        UPDATE memory_hygiene_runs
        SET deleted = $1, consolidated = $2,
            consolidate_failed = consolidate_failed || $3::jsonb, applied_at = now()
        WHERE id = $4
        """,
        int(result["deleted"]),
        int(result["consolidated"]) if "consolidated" in result else None,
        json.dumps(result.get("consolidate_failed", [])),
        run_id,
    )
    logger.info(
        "Memory hygiene deleted %s memories and consolidated %s watches from run %s",
        result["deleted"],
        result.get("consolidated", 0),
        run_id,
    )

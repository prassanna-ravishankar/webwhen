"""Compare a day of shadow runs with production.

Two steps, so no credentials leave either side:

    # read-only snapshot of one database; connection from libpq env vars (PGHOST, PGUSER,
    # PGPASSWORD, PGDATABASE, ...). Needs only asyncpg, so it runs in the prod API pod's venv.
    python diff.py collect --since 2026-12-16T00:00Z --until 2026-12-17T00:00Z > prod.json

    # join the two snapshots into the daily note (stdlib only)
    python diff.py report shadow.json prod.json [--egress-log tail.txt] > note.md

The comparison covers watches active in both databases that production has not edited
since the shadow's snapshot (shadow_meta.snapshot_at).
"""

import argparse
import asyncio
import json
import re
import sys
from collections import Counter
from datetime import datetime

# late_seconds: how long after its due time a run started. The due time is
# what the scheduler set after the watch's previous run: that run's next_run,
# or 24h after it finished when next_run was missing or already past
# (scheduler/job.py _resolve_next_run). The 30-day lookback finds the previous
# run for the first run in the window. Failed runs record no next_run (their
# retry time isn't stored), so the run after one has no due time.
EXECUTIONS = """
SELECT e.task_id::text, e.started_at, e.status, e.notification IS NOT NULL AS notified,
       e.error_category, extract(epoch FROM e.completed_at - e.started_at) AS seconds,
       extract(epoch FROM e.started_at - CASE
           WHEN e.prev_next_run > e.prev_completed_at THEN e.prev_next_run
           ELSE e.prev_completed_at + interval '24 hours'
       END) AS late_seconds
FROM (
    SELECT x.*,
           lag(CASE WHEN x.result->>'next_run' ~ '^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}'
                    THEN (x.result->>'next_run')::timestamptz END)
               OVER w AS prev_next_run,
           lag(CASE WHEN x.status = 'success' THEN x.completed_at END) OVER w AS prev_completed_at
    FROM task_executions x
    WHERE x.started_at >= $1::timestamptz - interval '30 days' AND x.started_at < $2
    WINDOW w AS (PARTITION BY x.task_id ORDER BY x.started_at)
) e
WHERE e.started_at >= $1
ORDER BY e.started_at
"""
# A run that starts this long after its due time counts as late.
LATE_SECONDS = 120
TASKS = "SELECT id::text, state, updated_at FROM tasks"
SENDS = """
SELECT notification_type, status, count(*) FROM notification_sends
WHERE created_at >= $1 AND created_at < $2 GROUP BY 1, 2
"""
WEBHOOKS = """
SELECT CASE WHEN delivered_at IS NOT NULL THEN 'delivered'
            WHEN failed_at IS NOT NULL THEN 'failed' ELSE 'pending' END, count(*)
FROM webhook_deliveries WHERE created_at >= $1 AND created_at < $2 GROUP BY 1
"""


def parse_time(value: str) -> datetime:
    return datetime.fromisoformat(value)


async def collect(since: datetime, until: datetime) -> dict:
    import asyncpg  # only collect needs it

    conn = await asyncpg.connect(
        server_settings={"default_transaction_read_only": "on"}
    )
    try:
        meta = None
        if await conn.fetchval("SELECT to_regclass('public.shadow_meta')"):
            row = await conn.fetchrow(
                "SELECT snapshot_at, sample_pct FROM shadow_meta ORDER BY scrubbed_at DESC LIMIT 1"
            )
            meta = {
                "snapshot_at": row["snapshot_at"].isoformat(),
                "sample_pct": row["sample_pct"],
            }
        return {
            "database": await conn.fetchval("SELECT current_database()"),
            "since": since.isoformat(),
            "until": until.isoformat(),
            "shadow_meta": meta,
            "tasks": {
                r["id"]: {
                    "state": r["state"],
                    "updated_at": r["updated_at"].isoformat(),
                }
                for r in await conn.fetch(TASKS)
            },
            "executions": [
                {
                    "task_id": r["task_id"],
                    "day": r["started_at"].date().isoformat(),
                    "status": r["status"],
                    "notified": r["notified"],
                    "error_category": r["error_category"],
                    "seconds": float(r["seconds"])
                    if r["seconds"] is not None
                    else None,
                    "late_seconds": float(r["late_seconds"])
                    if r["late_seconds"] is not None
                    else None,
                }
                for r in await conn.fetch(EXECUTIONS, since, until)
            ],
            "sends": {
                f"{r[0]}:{r[1]}": r[2] for r in await conn.fetch(SENDS, since, until)
            },
            "webhooks": {r[0]: r[1] for r in await conn.fetch(WEBHOOKS, since, until)},
        }
    finally:
        await conn.close()


def compared_watches(shadow: dict, prod: dict) -> set[str]:
    snapshot = parse_time(shadow["shadow_meta"]["snapshot_at"])
    return {
        task_id
        for task_id, task in shadow["tasks"].items()
        if task["state"] == "active"
        and prod["tasks"].get(task_id, {}).get("state") == "active"
        and parse_time(prod["tasks"][task_id]["updated_at"]) <= snapshot
    }


def summarise(executions: list[dict]) -> dict:
    seconds = sorted(e["seconds"] for e in executions if e["seconds"] is not None)
    late = [
        e["late_seconds"]
        for e in executions
        if (e.get("late_seconds") or 0) > LATE_SECONDS
    ]

    def percentile(p: float) -> float | None:
        return (
            round(seconds[min(len(seconds) - 1, int(p * len(seconds)))], 1)
            if seconds
            else None
        )

    return {
        "runs": len(executions),
        "success": sum(e["status"] == "success" for e in executions),
        "notified": sum(e["notified"] for e in executions),
        "errors": Counter(
            e["error_category"] for e in executions if e["error_category"]
        ),
        "p50": percentile(0.5),
        "p95": percentile(0.95),
        "late": len(late),
        "worst_late": round(max(late)) if late else None,
    }


def agreement(shadow_runs: list[dict], prod_runs: list[dict]) -> Counter:
    """Per watch-day where both ran: did each produce a notification?"""

    def by_day(runs: list[dict]) -> dict[tuple[str, str], bool]:
        days: dict[tuple[str, str], bool] = {}
        for e in runs:
            key = (e["task_id"], e["day"])
            days[key] = days.get(key, False) or e["notified"]
        return days

    s, p = by_day(shadow_runs), by_day(prod_runs)
    outcome = Counter()
    for key in s.keys() & p.keys():
        outcome[
            {
                (True, True): "both",
                (False, False): "neither",
                (False, True): "prod only",
                (True, False): "shadow only",
            }[(s[key], p[key])]
        ] += 1
    return outcome


def egress_counts(path: str | None) -> Counter:
    if not path:
        return Counter()
    pattern = re.compile(
        r"SHADOW_EGRESS_BLOCKED source=(\S+) method=(\S+) host=(\S+) .*reason=(.+)$"
    )
    counts = Counter()
    with open(path) as log:
        for line in log:
            if match := pattern.search(line.strip()):
                source, method, host, reason = match.groups()
                counts[f"{source} {method} {host} ({reason})"] += 1
    return counts


def report(shadow: dict, prod: dict, egress_log: str | None) -> str:
    if not shadow.get("shadow_meta"):
        sys.exit(
            "the first snapshot must come from torale_shadow (it has no shadow_meta)"
        )
    watches = compared_watches(shadow, prod)
    s_runs = [e for e in shadow["executions"] if e["task_id"] in watches]
    p_runs = [e for e in prod["executions"] if e["task_id"] in watches]
    s, p = summarise(s_runs), summarise(p_runs)
    agree = agreement(s_runs, p_runs)
    compared_days = sum(agree.values())
    missing = sorted({e["task_id"] for e in p_runs} - {e["task_id"] for e in s_runs})
    shadow_only_errors = sorted(set(s["errors"]) - set(p["errors"]))
    egress = egress_counts(egress_log)

    def rate(x: dict) -> str:
        return (
            f"{x['success']}/{x['runs']} ({100 * x['success'] / x['runs']:.0f}%)"
            if x["runs"]
            else "0/0"
        )

    def lateness(x: dict) -> str:
        return f"{x['late']} (worst {x['worst_late']}s)" if x["late"] else "0"

    def errors(x: dict) -> str:
        return ", ".join(f"{k} {v}" for k, v in x["errors"].most_common()) or "none"

    lines = [
        "---",
        f"title: webwhen shadow diff {shadow['since'][:10]}",
        "tags: [project/torale, infra/cloudflare, cf-shadow-diff]",
        "---",
        "",
        f"# Shadow diff, {shadow['since']} to {shadow['until']}",
        "",
        (
            f"Compared {len(watches)} watches (active in both, not edited in production since the "
            f"snapshot at {shadow['shadow_meta']['snapshot_at']}; "
            f"sample {shadow['shadow_meta']['sample_pct']}%). Plan: [[torale-cloudflare-shadow-plan]]."
        ),
        "",
        "| | Production | Shadow |",
        "|---|---|---|",
        f"| Runs | {p['runs']} | {s['runs']} |",
        f"| Succeeded | {rate(p)} | {rate(s)} |",
        f"| Runs with a notification | {p['notified']} | {s['notified']} |",
        f"| Duration p50 / p95 (s) | {p['p50']} / {p['p95']} | {s['p50']} / {s['p95']} |",
        f"| Started over {LATE_SECONDS // 60} min after due | {lateness(p)} | {lateness(s)} |",
        f"| Error categories | {errors(p)} | {errors(s)} |",
        f"| Email sends by status | {prod['sends'] or 'none'} | {shadow['sends'] or 'none'} |",
        f"| Webhook rows | {prod['webhooks'] or 'none'} | {shadow['webhooks'] or 'none'} |",
        "",
        "## Findings",
        f"- Watches that ran in production but not in the shadow: {len(missing)}"
        + (f" ({', '.join(m[:8] for m in missing[:10])})" if missing else ""),
        f"- Error categories seen only in the shadow: {', '.join(shadow_only_errors) or 'none'}",
        f"- Notification decision, per watch-day where both ran ({compared_days}): "
        + (", ".join(f"{k} {v}" for k, v in sorted(agree.items())) or "no overlap")
        + (
            f"; agreement {100 * (agree['both'] + agree['neither']) / compared_days:.0f}%"
            if compared_days
            else ""
        ),
        "- Shadow emails must all be `skipped` and webhook rows never `delivered`: "
        + (
            "OK"
            if {k.split(":")[1] for k in shadow["sends"]} <= {"skipped"}
            and not shadow["webhooks"].get("delivered")
            else "**CHECK: a shadow send is not skipped**"
        ),
    ]
    if egress_log:
        lines += [
            "",
            "## Blocked egress",
            *(f"- {k}: {v}" for k, v in egress.most_common()),
        ]
        if not egress:
            lines.append("- none")
    return "\n".join(lines) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="command", required=True)
    c = sub.add_parser("collect")
    c.add_argument("--since", required=True, type=parse_time)
    c.add_argument("--until", required=True, type=parse_time)
    r = sub.add_parser("report")
    r.add_argument("shadow")
    r.add_argument("prod")
    r.add_argument("--egress-log")
    args = parser.parse_args()
    if args.command == "collect":
        json.dump(asyncio.run(collect(args.since, args.until)), sys.stdout)
    else:
        with open(args.shadow) as s, open(args.prod) as p:
            sys.stdout.write(report(json.load(s), json.load(p), args.egress_log))


if __name__ == "__main__":
    main()

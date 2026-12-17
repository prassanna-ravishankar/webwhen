"""The cutover's D1-side steps (plan section 6), one subcommand per gate. Each
prints counts only and exits 1 when its gate fails; none prints row contents.

    gate EXPORT [--now ISO]          step 1, after the freeze and export: the
                                     scheduler matches next_run, nothing is
                                     running, no webhook is pending, and no
                                     active watch is due within 45 minutes
    paused --target ...              the kill switch is on (before load, seed
                                     and any rollback readback)
    seed --target ...                step 5: ask the next cron tick to seed one
                                     agent per active watch (kill switch on)
    seeded --target ... [--since ISO]
                                     step 5's check: the request was claimed,
                                     and a health report after it shows every
                                     active watch armed (no drift, no errors)
    go --target ... --yes            step 7: kill switch off
    pause --target ... --yes         rollback R2 step 1: kill switch on

Targets as in migrate.py: --local --persist-to DIR, or --remote.
"""

import argparse
import json
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

from canonical import canonical_row
from migrate import ALL_TABLES, d1_query, read_export, scheduler_mismatches, target_args, validate
from spec import TABLES

DUE_MARGIN = timedelta(minutes=45)
TICK_SLACK = timedelta(seconds=60)


def _now(text: str | None) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00")) if text else datetime.now(UTC)


def _ts(value: str | None) -> datetime | None:
    return datetime.fromisoformat(value.replace("Z", "+00:00")) if value else None


def gate_counts(export, now: datetime) -> dict[str, int]:
    tasks = [canonical_row(TABLES["tasks"], t) for t in export.rows.get("tasks", [])]
    active = [t for t in tasks if t["state"] == "active"]
    due_soon = sum(
        1 for t in active if (due := _ts(t["next_run"])) is not None and due < now + DUE_MARGIN
    )
    # Both pending (row created, run not started) and running are in flight.
    in_flight = sum(
        1 for e in export.rows.get("task_executions", []) if e["status"] in ("pending", "running")
    )
    # Rows without config_hash predate managed delivery: nothing retries them.
    pending = sum(
        1
        for d in export.rows.get("webhook_deliveries", [])
        if d["config_hash"] is not None and d["delivered_at"] is None and d["failed_at"] is None
    )
    return {
        "active watches": len(active),
        "scheduler mismatches": scheduler_mismatches(export),
        "in-flight executions": in_flight,
        "pending webhook deliveries": pending,
        "active watches due within 45 min": due_soon,
    }


def cmd_gate(args: argparse.Namespace) -> None:
    export = read_export(Path(args.export))
    validate(export, ALL_TABLES)
    counts = gate_counts(export, _now(args.now))
    for name, n in counts.items():
        print(f"{name:36} {n}")
    failing = [k for k, n in counts.items() if k != "active watches" and n]
    if failing:
        raise SystemExit(f"gate failed: {', '.join(failing)}")
    print("gate passed")


def _flag(target: list[str], name: str) -> int | None:
    rows = d1_query(target, f"SELECT enabled FROM runtime_flags WHERE name = '{name}'")
    return rows[0]["enabled"] if rows else None


def _require_paused(target: list[str]) -> None:
    # A missing flag counts as on in the Worker; here only an explicit 1 passes.
    if _flag(target, "watches_paused") != 1:
        raise SystemExit("kill switch is not on")


def _set_flag(target: list[str], name: str, enabled: int) -> None:
    d1_query(
        target,
        f"INSERT INTO runtime_flags (name, enabled) VALUES ('{name}', {enabled}) "
        f"ON CONFLICT (name) DO UPDATE SET enabled = excluded.enabled, "
        "updated_at = strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z'",
    )


def cmd_paused(args: argparse.Namespace) -> None:
    _require_paused(target_args(args))
    print("kill switch on")


def cmd_seed(args: argparse.Namespace) -> None:
    target = target_args(args)
    _require_paused(target)
    _set_flag(target, "seed_requested", 1)
    at = d1_query(target, "SELECT updated_at FROM runtime_flags WHERE name = 'seed_requested'")[0][
        "updated_at"
    ]
    print(
        f"seed requested at {at}; the next cron tick (every 15 min) seeds. "
        f"Check with: seeded --since {at}"
    )


def seeded_problems(
    flag: int | None, report_row: dict | None, active: int, since: datetime | None
) -> list[str]:
    problems = []
    if flag != 0:
        problems.append("seed request not claimed yet (or re-requested after an error)")
    if report_row is None:
        return problems + ["no health report yet"]
    checked = _ts(report_row["checked_at"])
    # A report is stamped with its tick's scheduled time, which can be a few
    # seconds before the claim; the report before that is a full tick earlier.
    if since is not None and (checked is None or checked <= since - TICK_SLACK):
        problems.append("no health report since the request")
    report = json.loads(report_row["report"])
    if report.get("active") != active:
        problems.append(
            f"health report counts {report.get('active')} active watches, D1 has {active}"
        )
    for key in ("drift", "errors", "stuck"):
        if report.get(key):
            problems.append(f"{key}: {len(report[key])}")
    return problems


def cmd_seeded(args: argparse.Namespace) -> None:
    target = target_args(args)
    active = d1_query(target, "SELECT count(*) AS n FROM tasks WHERE state = 'active'")[0]["n"]
    rows = d1_query(target, "SELECT checked_at, report FROM health_report WHERE id = 1")
    problems = seeded_problems(
        _flag(target, "seed_requested"), rows[0] if rows else None, active, _ts(args.since)
    )
    print(f"active watches: {active}")
    if problems:
        raise SystemExit("not seeded: " + "; ".join(problems))
    print("every active watch armed; mirror matches next_run")


def cmd_go(args: argparse.Namespace) -> None:
    if not args.yes:
        raise SystemExit("go turns the kill switch off and watches start running: pass --yes")
    target = target_args(args)
    _set_flag(target, "watches_paused", 0)
    print(f"kill switch off (watches_paused = {_flag(target, 'watches_paused')})")


def cmd_pause(args: argparse.Namespace) -> None:
    if not args.yes:
        raise SystemExit("pause stops every watch from running: pass --yes")
    target = target_args(args)
    _set_flag(target, "watches_paused", 1)
    print(f"kill switch on (watches_paused = {_flag(target, 'watches_paused')})")


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    def targeted(name: str, fn) -> argparse.ArgumentParser:
        p = sub.add_parser(name)
        p.add_argument("--remote", action="store_true")
        p.add_argument("--local", action="store_true")
        p.add_argument("--persist-to")
        p.set_defaults(fn=fn)
        return p

    p = sub.add_parser("gate")
    p.add_argument("export")
    p.add_argument("--now")
    p.set_defaults(fn=cmd_gate)
    targeted("paused", cmd_paused)
    targeted("seed", cmd_seed)
    targeted("seeded", cmd_seeded).add_argument("--since")
    targeted("go", cmd_go).add_argument("--yes", action="store_true")
    targeted("pause", cmd_pause).add_argument("--yes", action="store_true")
    args = parser.parse_args()
    if getattr(args, "remote", False) == getattr(args, "local", False) and args.cmd != "gate":
        sys.exit("give exactly one of --remote or --local")
    args.fn(args)


if __name__ == "__main__":
    main()

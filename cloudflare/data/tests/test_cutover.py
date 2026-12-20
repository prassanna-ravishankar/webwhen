"""cutover.py: the gate on a synthetic freeze export, the seeded check, and the
kill switch and seed flags on a local D1 (wrangler, no account)."""

import json
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path

import pytest

from cutover import DUE_MARGIN, gate_counts, seeded_problems
from migrate import DATABASE, WORKER_DIR, Export, d1_query, reverse_sql, wrangler
from spec import TABLES

HERE = Path(__file__).resolve().parent
NOW = datetime(2030, 1, 7, 9, 0, tzinfo=UTC)


def _row(table: str, **values) -> dict:
    return {**dict.fromkeys(TABLES[table].columns), **values}


def _task(n: int, state: str, next_run: str | None) -> dict:
    return _row(
        "tasks",
        id=f"00000000-0000-4000-8000-{n:012d}",
        user_id="00000000-0000-4000-8000-000000000999",
        name="w",
        state=state,
        next_run=next_run,
    )


def _export(tasks, jobs=(), executions=(), deliveries=()) -> Export:
    return Export(
        {},
        {},
        {
            "tasks": list(tasks),
            "apscheduler_jobs": list(jobs),
            "task_executions": list(executions),
            "webhook_deliveries": list(deliveries),
        },
    )


def _job(task: dict, when: datetime) -> dict:
    return {"id": f"task-{task['id']}", "next_run_time": when.timestamp(), "job_state": None}


def test_gate_passes_a_quiet_freeze():
    later = NOW + DUE_MARGIN * 2
    t = _task(1, "active", later.isoformat())
    paused = _task(2, "paused", None)
    counts = gate_counts(_export([t, paused], [_job(t, later)]), NOW)
    assert counts == {
        "active watches": 1,
        "scheduler mismatches": 0,
        "in-flight executions": 0,
        "pending webhook deliveries": 0,
        "active watches due within 45 min": 0,
    }


def test_gate_counts_every_reason_to_stop():
    soon = NOW + DUE_MARGIN / 2
    later = NOW + DUE_MARGIN * 2
    due = _task(1, "active", soon.isoformat())
    drifted = _task(2, "active", later.isoformat())
    counts = gate_counts(
        _export(
            [due, drifted],
            [_job(due, soon), _job(drifted, later + DUE_MARGIN)],
            [
                _row("task_executions", status="running"),
                _row("task_executions", status="pending"),
                _row("task_executions", status="success"),
            ],
            [
                _row("webhook_deliveries", config_hash="h", delivered_at=None, failed_at=None),
                # Legacy (no config_hash): never retried, so never pending.
                _row("webhook_deliveries", config_hash=None, delivered_at=None, failed_at=None),
                _row(
                    "webhook_deliveries", delivered_at="2030-01-01T00:00:00+00:00", failed_at=None
                ),
                _row(
                    "webhook_deliveries", delivered_at=None, failed_at="2030-01-01T00:00:00+00:00"
                ),
            ],
        ),
        NOW,
    )
    assert counts["scheduler mismatches"] == 1
    assert counts["in-flight executions"] == 2
    assert counts["pending webhook deliveries"] == 1
    assert counts["active watches due within 45 min"] == 1


def test_seeded_wants_a_claimed_request_and_a_clean_report_after_it():
    since = datetime(2030, 1, 7, 9, 1, tzinfo=UTC)
    report = {
        "checked_at": "2030-01-07T09:15:00.000Z",
        "report": json.dumps({"active": 2, "drift": [], "errors": [], "stuck": []}),
    }
    assert seeded_problems(0, report, 2, since) == []
    assert seeded_problems(1, report, 2, since) == [
        "seed request not claimed yet (or re-requested after an error)"
    ]
    assert seeded_problems(0, None, 2, since) == ["no health report yet"]
    # Stamped with the tick's scheduled time, just before the request: still counts.
    tick = {**report, "checked_at": "2030-01-07T09:00:30.000Z"}
    assert seeded_problems(0, tick, 2, since) == []
    old = {**report, "checked_at": "2030-01-07T08:45:00.000Z"}
    assert seeded_problems(0, old, 2, since) == ["no health report since the request"]
    drift = {
        **report,
        "report": json.dumps({"active": 1, "drift": [{"taskId": "x"}], "errors": [], "stuck": []}),
    }
    assert seeded_problems(0, drift, 2, since) == [
        "health report counts 1 active watches, D1 has 2",
        "drift: 1",
    ]


def _cutover(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(HERE.parent / "cutover.py"), *args],
        capture_output=True,
        text=True,
        cwd=HERE.parent,
    )


def test_flags_on_a_local_d1(tmp_path):
    local = ["--local", "--persist-to", str(tmp_path / "d1")]
    if not (WORKER_DIR / "node_modules" / ".bin" / "wrangler").exists():
        pytest.skip("wrangler is not installed in cloudflare/webwhen")
    wrangler("d1", "migrations", "apply", DATABASE, *local)  # a failure here fails the test

    # Migrations leave the kill switch on.
    assert _cutover("paused", *local).returncode == 0
    seed = _cutover("seed", *local)
    assert seed.returncode == 0, seed.stderr
    assert d1_query(local, "SELECT enabled FROM runtime_flags WHERE name = 'seed_requested'") == [
        {"enabled": 1}
    ]
    assert "not claimed" in _cutover("seeded", *local).stderr

    assert _cutover("go", *local).returncode != 0  # needs --yes
    assert _cutover("go", *local, "--yes").returncode == 0
    assert _cutover("paused", *local).returncode != 0
    assert _cutover("seed", *local).returncode != 0  # never seed with watches live
    assert _cutover("pause", *local, "--yes").returncode == 0
    assert _cutover("paused", *local).returncode == 0


def test_reverse_refuses_undrained_work():
    busy = _export(
        [],
        executions=[_row("task_executions", status="pending")],
        deliveries=[_row("webhook_deliveries", config_hash="managed")],
    )
    with pytest.raises(SystemExit, match="in-flight executions: 1, pending webhook deliveries: 1"):
        reverse_sql(_export([]), busy)


def test_reverse_invalidates_changed_future_job_and_keeps_unchanged_job():
    earlier = (NOW + DUE_MARGIN * 2).isoformat()
    later = (NOW + DUE_MARGIN * 3).isoformat()
    changed = _task(1, "active", earlier)
    unchanged = _task(2, "active", earlier)
    deleted = _task(3, "active", earlier)
    before = _export([changed, unchanged, deleted])
    after = _export([{**changed, "next_run": later}, unchanged])
    statements, _ = reverse_sql(before, after)
    jobs = [s for s in statements if s.startswith("DELETE FROM apscheduler_jobs")]
    expected_ids = f"'task-{changed['id']}', 'task-{deleted['id']}'"
    assert jobs == [f"DELETE FROM apscheduler_jobs WHERE id IN ({expected_ids});"]
    assert statements.index(jobs[0]) < statements.index("COMMIT;")

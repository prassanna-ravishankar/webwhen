"""Weekly memory hygiene job: roster, export before delete, and modes."""

import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from webwhen.scheduler import memory_hygiene

ROSTER = [{"task_id": "w1", "user_id": "u1"}]
ROSTER_AT_APPLY = [*ROSTER, {"task_id": "w9", "user_id": "u1"}]
PLAN = {
    "roster_size": 1,
    "kept": 5,
    "counts": {"dated": 1, "gone": 1},
    "removals": [
        {"id": "m1", "rule": "dated", "app_id": "w1"},
        {"id": "m2", "rule": "gone", "app_id": "w2"},
        {"id": "m3", "rule": "gone", "app_id": "w9"},
        {"id": "m4", "rule": "cap", "app_id": "w1"},
    ],
}


class FakeDb:
    """Records calls in order; the stored export comes back on the apply read."""

    def __init__(self):
        self.calls: list[str] = []
        self.stored: str | None = None

    async def fetch_all(self, query, *args):
        if "FROM users" in query:
            return [{"id": "u1"}, {"id": "u2"}]
        self.calls.append("roster")
        # w9 is created and runs while the plan is being made.
        return ROSTER_AT_APPLY if "read export" in self.calls else ROSTER

    async def fetch_val(self, query, *args):
        if "INSERT INTO memory_hygiene_runs" in query:
            self.calls.append("export")
            self.stored = args[4]
            return 7
        if "SELECT removed" in query:
            self.calls.append("read export")
            return self.stored
        return 3  # previous roster size

    async def execute(self, query, *args):
        self.calls.append("mark applied" if "UPDATE" in query else "prune")


def agent_calls(db: FakeDb):
    async def call(metadata):
        db.calls.append(metadata["mode"])
        if metadata["mode"] == "hygiene_plan":
            return PLAN
        return {"deleted": len(metadata["memory_ids"])}

    return AsyncMock(side_effect=call)


async def run(mode: str, db: FakeDb, agent: AsyncMock) -> None:
    with (
        patch.object(memory_hygiene, "db", db),
        patch.object(memory_hygiene, "call_hygiene_agent", agent),
        patch.object(memory_hygiene, "settings", MagicMock(memory_hygiene=mode)),
    ):
        await memory_hygiene.run_memory_hygiene()


@pytest.mark.asyncio
async def test_off_does_nothing():
    db = FakeDb()
    agent = agent_calls(db)

    await run("off", db, agent)

    assert db.calls == []
    agent.assert_not_awaited()


@pytest.mark.asyncio
async def test_dryrun_plans_and_exports_but_deletes_nothing():
    db = FakeDb()
    agent = agent_calls(db)

    await run("dryrun", db, agent)

    assert db.calls == ["roster", "hygiene_plan", "export", "prune"]
    plan_call = agent.await_args_list[0].args[0]
    assert plan_call == {
        "mode": "hygiene_plan",
        "roster": ROSTER,
        "previous_roster_size": 3,
        "user_ids": ["u1", "u2"],
    }
    assert json.loads(db.stored) == PLAN["removals"]


@pytest.mark.asyncio
async def test_on_exports_then_deletes_stored_ids_except_cap_and_watches_back_in_the_roster():
    db = FakeDb()
    agent = agent_calls(db)

    await run("on", db, agent)

    assert db.calls == [
        "roster",
        "hygiene_plan",
        "export",
        "read export",
        "roster",
        "hygiene_apply",
        "mark applied",
        "prune",
    ]
    apply_call = agent.await_args_list[1].args[0]
    assert apply_call == {"mode": "hygiene_apply", "memory_ids": ["m1", "m2"]}


@pytest.mark.asyncio
async def test_a_failed_plan_stores_and_deletes_nothing():
    db = FakeDb()
    agent = AsyncMock(side_effect=RuntimeError("RosterError: empty roster"))

    with pytest.raises(RuntimeError):
        await run("on", db, agent)

    assert db.calls == ["roster"]

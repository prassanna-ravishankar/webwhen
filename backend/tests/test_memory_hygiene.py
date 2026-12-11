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
        {"id": "m5", "rule": "consolidate", "app_id": "w1"},
    ],
    "consolidations": [
        {"user_id": "u1", "app_id": "w1", "original_ids": ["m5"], "summaries": ["s"]},
        {"user_id": "u1", "app_id": "w2", "original_ids": ["m6"], "summaries": ["t"]},
    ],
    "consolidate_failed": [{"app_id": "w3", "reason": "no summaries left"}],
}


PREVIOUS_FAILURES = [{"app_id": "w1", "notes": "abc", "reason": "no summaries left"}]


class FakeDb:
    """Records calls in order; the stored export comes back on the apply read."""

    def __init__(self):
        self.calls: list[str] = []
        self.stored: str | None = None
        self.consolidations: str | None = None
        self.updates: list[tuple] = []

    async def fetch_all(self, query, *args):
        if "FROM users" in query:
            return [{"id": "u1"}, {"id": "u2"}]
        self.calls.append("roster")
        # w9 is created and runs while the plan is being made.
        return ROSTER_AT_APPLY if "read export" in self.calls else ROSTER

    async def fetch_val(self, query, *args):
        if "INSERT INTO memory_hygiene_runs" in query:
            self.calls.append("export")
            self.stored, self.consolidations = args[4], args[5]
            return 7
        raise AssertionError(f"unexpected fetch_val: {query}")

    async def fetch_one(self, query, *args):
        if "roster_size" in query:
            # The previous run: its roster size and the watches it failed to consolidate.
            return {"roster_size": 3, "consolidate_failed": json.dumps(PREVIOUS_FAILURES)}
        self.calls.append("read export")
        return {"removed": self.stored, "consolidations": self.consolidations}

    async def execute(self, query, *args):
        if "UPDATE" in query:
            self.updates.append(args)
        self.calls.append("mark applied" if "UPDATE" in query else "prune")


def agent_calls(db: FakeDb):
    async def call(metadata):
        db.calls.append(metadata["mode"])
        if metadata["mode"] == "hygiene_plan":
            return PLAN
        return {
            "deleted": float(len(metadata["memory_ids"])),
            "consolidated": float(len(metadata["consolidations"])),
            "consolidate_failed": [],
        }

    return AsyncMock(side_effect=call)


async def run(
    mode: str, db: FakeDb, agent: AsyncMock, consolidation: str = "off", shadow: bool = False
) -> None:
    settings = MagicMock(
        memory_hygiene=mode, memory_consolidation=consolidation, webwhen_shadow=shadow
    )
    with (
        patch.object(memory_hygiene, "db", db),
        patch.object(memory_hygiene, "call_hygiene_agent", agent),
        patch.object(memory_hygiene, "settings", settings),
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
async def test_shadow_does_nothing_even_when_hygiene_is_on():
    db = FakeDb()
    agent = agent_calls(db)

    await run("on", db, agent, consolidation="on", shadow=True)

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
        "consolidate": False,
        "previous_failures": PREVIOUS_FAILURES,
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
    assert apply_call == {
        "mode": "hygiene_apply",
        "memory_ids": ["m1", "m2"],
        "consolidations": [],
        "run_id": 7,
    }
    assert db.updates[0][:2] == (2, 0)


@pytest.mark.asyncio
async def test_consolidation_dryrun_asks_for_summaries_and_stores_them_without_applying():
    db = FakeDb()
    agent = agent_calls(db)

    await run("on", db, agent, consolidation="dryrun")

    assert agent.await_args_list[0].args[0]["consolidate"] is True
    assert json.loads(db.consolidations) == PLAN["consolidations"]
    assert agent.await_args_list[1].args[0]["consolidations"] == []


@pytest.mark.asyncio
async def test_consolidation_on_applies_stored_summaries_of_watches_still_in_the_roster():
    db = FakeDb()
    agent = agent_calls(db)

    await run("on", db, agent, consolidation="on")

    apply_call = agent.await_args_list[1].args[0]
    # Consolidate originals go only through their consolidation, never as plain deletes.
    assert apply_call["memory_ids"] == ["m1", "m2"]
    assert apply_call["consolidations"] == [PLAN["consolidations"][0]]
    assert db.updates[0][:2] == (2, 1)


@pytest.mark.asyncio
async def test_consolidation_on_with_hygiene_dryrun_applies_nothing():
    db = FakeDb()
    agent = agent_calls(db)

    await run("dryrun", db, agent, consolidation="on")

    assert [c.args[0]["mode"] for c in agent.await_args_list] == ["hygiene_plan"]


@pytest.mark.asyncio
async def test_a_failed_plan_stores_and_deletes_nothing():
    db = FakeDb()
    agent = AsyncMock(side_effect=RuntimeError("RosterError: empty roster"))

    with pytest.raises(RuntimeError):
        await run("on", db, agent)

    assert db.calls == ["roster"]

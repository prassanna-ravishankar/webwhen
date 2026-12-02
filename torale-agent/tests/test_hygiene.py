"""Weekly memory hygiene: which watch memories go, and the guards around planning."""

from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

import hygiene
from hygiene import (
    DATED_GUARD_SINCE,
    MEMORY_CAP,
    Plan,
    RosterError,
    apply_hygiene,
    plan_hygiene,
    plan_watch,
)

KNOWN = "Hypebeast drop section provides structured schedules for upcoming streetwear collection releases."
REPEAT = "Hypebeast drop section provides launch information for upcoming streetwear collections."


def memory(text: str, n: int, **extra) -> dict:
    """Memory n, stored n minutes after the dated guard went live."""
    created = (DATED_GUARD_SINCE + timedelta(minutes=n)).isoformat()
    return {"id": f"m{n}", "memory": text, "created_at": created} | extra


def removed(plan: Plan) -> dict[str, str]:
    return {m["id"]: m["rule"] for m in plan.removals}


def test_dated_status_goes_and_patterns_stay():
    plan = Plan()

    kept = plan_watch(
        [
            memory("Silver dipped below $40 in late November 2026.", 1),
            memory("The Steam Summer Sale usually starts in late June.", 2),
        ],
        plan,
    )

    assert removed(plan) == {"m1": "dated"}
    assert kept == 1


def test_dated_memories_from_before_the_guard_were_reviewed_and_stay():
    older = memory("Search results for tour dates surface 2017 articles.", 1)
    older["created_at"] = "2026-11-20T08:00:00-08:00"
    plan = Plan()

    plan_watch([older], plan)

    assert removed(plan) == {}


def test_a_newer_repeat_goes_and_the_oldest_stays():
    plan = Plan()

    plan_watch([memory(REPEAT, 2), memory(KNOWN, 1)], plan)

    assert removed(plan) == {"m2": "repeat"}


def test_a_repeat_naming_a_new_source_stays():
    plan = Plan()

    plan_watch(
        [
            memory(KNOWN, 1),
            memory(
                "Hypebeast and Highsnobiety drop sections provide schedules for upcoming streetwear collection releases.",
                2,
            ),
        ],
        plan,
    )

    assert removed(plan) == {}


def test_a_repeat_starting_with_a_different_source_stays():
    plan = Plan()

    plan_watch(
        [memory(KNOWN, 1), memory(KNOWN.replace("Hypebeast", "Highsnobiety"), 2)], plan
    )

    assert removed(plan) == {}


def test_over_the_cap_sourceless_memories_go_first_then_the_oldest():
    sourced = [
        memory(f"Source number {n} is on site{n}.example.com", n) for n in range(1, 81)
    ]
    sourceless = [
        memory("quiet weeks are common", 81),
        memory("prices barely move overnight", 82),
    ]
    plan = Plan()

    kept = plan_watch(sourced + sourceless, plan)

    assert kept == MEMORY_CAP
    assert removed(plan) == {"m81": "cap", "m82": "cap"}


def test_over_the_cap_with_every_memory_sourced_the_oldest_go():
    plan = Plan()

    plan_watch(
        [memory(f"Source {n} is on site{n}.example.com", n) for n in range(1, 83)], plan
    )

    assert removed(plan) == {"m1": "cap", "m2": "cap"}


def fake_mem0(apps: dict[str, list[dict]], watches: dict[tuple[str, str], list[dict]]):
    """A mem0 client whose entities are the app ids and whose get_all serves the filters."""

    async def get_all(filters, page, page_size):
        if "app_id" in filters:
            return {"results": apps[filters["app_id"]]}
        user, app = (
            f[k] for f, k in zip(filters["AND"], ("user_id", "app_id"), strict=True)
        )
        return {"results": watches.get((user, app), [])}

    entities = MagicMock()
    entities.json.return_value = {
        "results": [
            {"name": a, "type": "app"} for a in [*apps, *(a for _, a in watches)]
        ]
        + [{"name": "webwhen-system", "type": "app"}, {"name": "u1", "type": "user"}],
        "next": None,
    }
    return SimpleNamespace(
        get_all=AsyncMock(side_effect=get_all),
        async_client=SimpleNamespace(get=AsyncMock(return_value=entities)),
        batch_delete=AsyncMock(return_value={"message": "ok"}),
    )


@pytest.mark.asyncio
async def test_memories_of_watches_not_in_the_roster_go_and_shared_memory_is_untouched():
    mem0 = fake_mem0(
        apps={
            "deleted-watch": [
                memory("A pattern from a deleted watch.", 1, user_id="u1")
            ]
        },
        watches={
            ("u1", "w1"): [memory(KNOWN, 2), memory("Palace drops on Fridays.", 3)]
        },
    )

    plan = await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])

    assert plan["counts"] == {"gone": 1}
    assert [m["id"] for m in plan["removals"]] == ["m1"]
    assert plan["kept"] == 2
    queried = [c.kwargs["filters"] for c in mem0.get_all.await_args_list]
    assert {"app_id": "webwhen-system"} not in queried


@pytest.mark.parametrize(
    ("roster_size", "previous"),
    [(0, 0), (4, 10)],
    ids=["empty roster", "roster under half of last run's"],
)
@pytest.mark.asyncio
async def test_a_missing_or_shrunk_roster_plans_nothing(roster_size, previous):
    mem0 = fake_mem0(apps={}, watches={})
    roster = [{"task_id": f"w{n}", "user_id": "u1"} for n in range(roster_size)]

    with pytest.raises(RosterError):
        await plan_hygiene(mem0, roster, previous, ["u1"])

    mem0.get_all.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_foreign_roster_that_would_mostly_remove_unknown_watches_plans_nothing():
    """Staging shares prod's mem0 project: its roster sees prod's watches as deleted."""
    mem0 = fake_mem0(
        apps={
            "prod-watch": [
                memory(f"Prod pattern {n}.", n, user_id="u1") for n in range(1, 4)
            ]
        },
        watches={("u1", "staging-watch"): [memory("A staging pattern.", 5)]},
    )

    with pytest.raises(RosterError):
        await plan_hygiene(
            mem0, [{"task_id": "staging-watch", "user_id": "u1"}], 0, ["u1"]
        )


@pytest.mark.asyncio
async def test_memories_of_another_environments_users_are_never_gone():
    """Staging shares prod's mem0 project; its users are not in prod's user list."""
    mem0 = fake_mem0(
        apps={
            "staging-watch": [memory("A staging pattern.", 1, user_id="staging-user")]
        },
        watches={("u1", "w1"): [memory(KNOWN, 2)]},
    )

    plan = await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])

    assert plan["removals"] == []


@pytest.mark.asyncio
async def test_a_watch_with_more_memories_than_one_page_stops_the_plan(monkeypatch):
    monkeypatch.setattr(hygiene, "PAGE_SIZE", 1)
    mem0 = fake_mem0(apps={}, watches={})
    mem0.get_all = AsyncMock(
        return_value={"results": [memory(KNOWN, 1)], "next": "page 2"}
    )

    with pytest.raises(RuntimeError, match="PAGE_SIZE"):
        await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])


@pytest.mark.asyncio
async def test_apply_deletes_exactly_the_given_ids_in_batches(monkeypatch):
    monkeypatch.setattr(hygiene, "DELETE_BATCH", 2)
    mem0 = fake_mem0(apps={}, watches={})

    result = await apply_hygiene(mem0, ["a", "b", "c", "a"])

    assert result == {"deleted": 3}
    batches = [c.args[0] for c in mem0.batch_delete.await_args_list]
    assert batches == [[{"memory_id": "a"}, {"memory_id": "b"}], [{"memory_id": "c"}]]


@pytest.mark.asyncio
async def test_a_dropped_connection_on_a_listing_is_retried(monkeypatch):
    monkeypatch.setattr(hygiene, "RETRY_DELAY", 0)
    mem0 = fake_mem0(apps={}, watches={("u1", "w1"): [memory(KNOWN, 1)]})
    listing = mem0.get_all.side_effect
    failures = [hygiene.NetworkError("dropped", "NET_001")]

    async def flaky(**kwargs):
        if failures:
            raise failures.pop()
        return await listing(**kwargs)

    mem0.get_all = AsyncMock(side_effect=flaky)

    plan = await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])

    assert plan["kept"] == 1
    assert mem0.get_all.await_count == 2


@pytest.mark.asyncio
async def test_a_listing_that_keeps_failing_ends_the_plan(monkeypatch):
    monkeypatch.setattr(hygiene, "RETRY_DELAY", 0)
    mem0 = fake_mem0(apps={}, watches={})
    mem0.get_all = AsyncMock(side_effect=hygiene.NetworkError("down", "NET_001"))

    with pytest.raises(hygiene.NetworkError):
        await plan_hygiene(mem0, [{"task_id": "w1", "user_id": "u1"}], 1, ["u1"])

    assert mem0.get_all.await_count == hygiene.LIST_ATTEMPTS

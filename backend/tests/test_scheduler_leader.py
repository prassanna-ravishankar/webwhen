"""Tests for the advisory-lock scheduler leader (webwhen.scheduler.leader)."""

import asyncio
from unittest.mock import AsyncMock, Mock, create_autospec, patch

import pytest
from apscheduler.schedulers.base import BaseScheduler

from webwhen.scheduler import leader as leader_module
from webwhen.scheduler.leader import SCHEDULER_LOCK_KEY, SchedulerLeader, record_heartbeat


def make_conn(lock_granted: bool) -> AsyncMock:
    conn = AsyncMock()
    conn.fetchval.return_value = lock_granted
    return conn


@pytest.fixture
def scheduler():
    return create_autospec(BaseScheduler, instance=True)


async def tick_with(leader: SchedulerLeader, conn: AsyncMock) -> None:
    with patch("webwhen.scheduler.leader.asyncpg.connect", AsyncMock(return_value=conn)):
        await leader._tick()


async def test_acquiring_the_lock_resumes_the_scheduler(scheduler):
    leader = SchedulerLeader(scheduler, dsn="postgresql://test")
    conn = make_conn(lock_granted=True)

    await tick_with(leader, conn)

    conn.fetchval.assert_awaited_once_with("SELECT pg_try_advisory_lock($1)", SCHEDULER_LOCK_KEY)
    scheduler.resume.assert_called_once()
    assert leader.is_leader
    conn.close.assert_not_awaited()


async def test_lock_held_elsewhere_keeps_scheduler_paused(scheduler):
    leader = SchedulerLeader(scheduler, dsn="postgresql://test")
    conn = make_conn(lock_granted=False)

    await tick_with(leader, conn)

    scheduler.resume.assert_not_called()
    assert not leader.is_leader
    conn.close.assert_awaited_once()


async def test_leader_tick_wakes_scheduler_to_pick_up_other_pods_jobs(scheduler):
    leader = SchedulerLeader(scheduler, dsn="postgresql://test")
    conn = make_conn(lock_granted=True)
    await tick_with(leader, conn)

    await leader._tick()

    scheduler.wakeup.assert_called_once()


async def test_lost_lock_connection_pauses_and_steps_down(scheduler):
    leader = SchedulerLeader(scheduler, dsn="postgresql://test", interval_seconds=0)
    conn = make_conn(lock_granted=True)
    await tick_with(leader, conn)
    conn.fetchval.side_effect = ConnectionError("proxy gone")

    with pytest.raises(ConnectionError):
        await leader._tick()
    await leader._step_down()

    scheduler.pause.assert_called_once()
    assert not leader.is_leader


async def test_stop_pauses_before_releasing_the_lock(scheduler):
    leader = SchedulerLeader(scheduler, dsn="postgresql://test")
    conn = make_conn(lock_granted=True)
    await tick_with(leader, conn)
    order = []
    scheduler.pause.side_effect = lambda: order.append("pause")
    conn.close.side_effect = lambda: order.append("release")

    await leader.stop()

    assert order == ["pause", "release"]
    assert not leader.is_leader


async def test_stalled_only_when_leading_without_heartbeats(scheduler, monkeypatch):
    leader = SchedulerLeader(scheduler, dsn="postgresql://test")
    clock = [1000.0]
    monkeypatch.setattr(leader_module.time, "monotonic", lambda: clock[0])
    assert not leader.stalled  # not leading

    await tick_with(leader, make_conn(lock_granted=True))
    clock[0] += leader_module.STALL_SECONDS - 1
    assert not leader.stalled  # grace after taking the lock

    clock[0] += 2
    assert leader.stalled  # leading, no heartbeat for > STALL_SECONDS

    record_heartbeat()
    assert not leader.stalled


async def test_jobs_are_ensured_under_lock_before_resuming(scheduler):
    order = []
    ensure = Mock(side_effect=lambda _: order.append("ensure"))
    scheduler.resume.side_effect = lambda: order.append("resume")
    leader = SchedulerLeader(scheduler, dsn="postgresql://test", ensure_jobs=ensure)

    await tick_with(leader, make_conn(lock_granted=False))
    ensure.assert_not_called()

    await tick_with(leader, make_conn(lock_granted=True))
    assert order == ["ensure", "resume"]
    ensure.assert_called_once_with(scheduler)


async def test_current_leader_reconciles_jobs_after_connection_check(scheduler):
    ensure = Mock()
    conn = make_conn(lock_granted=True)
    leader = SchedulerLeader(scheduler, dsn="postgresql://test", ensure_jobs=ensure)
    await tick_with(leader, conn)
    ensure.reset_mock()

    await leader._tick()
    ensure.assert_called_once_with(scheduler)

    ensure.reset_mock()
    conn.fetchval.side_effect = ConnectionError("proxy gone")
    with pytest.raises(ConnectionError):
        await leader._tick()
    ensure.assert_not_called()


async def test_registration_failure_releases_lock_without_resuming(scheduler):
    ensure = Mock(side_effect=RuntimeError("jobstore unavailable"))
    conn = make_conn(lock_granted=True)
    leader = SchedulerLeader(scheduler, dsn="postgresql://test", ensure_jobs=ensure)

    with pytest.raises(RuntimeError, match="jobstore unavailable"):
        await tick_with(leader, conn)

    conn.close.assert_awaited_once()
    scheduler.resume.assert_not_called()
    assert not leader.is_leader


async def test_active_reconciliation_failure_pauses_releases_and_can_recover(scheduler):
    order = []
    ensure = Mock(side_effect=[None, RuntimeError("jobstore unavailable")])
    conn = make_conn(lock_granted=True)
    scheduler.pause.side_effect = lambda: order.append("pause")
    conn.close.side_effect = lambda: order.append("release")
    leader = SchedulerLeader(scheduler, dsn="postgresql://test", ensure_jobs=ensure)
    with (
        patch("webwhen.scheduler.leader.asyncpg.connect", AsyncMock(return_value=conn)),
        patch(
            "webwhen.scheduler.leader.asyncio.sleep",
            AsyncMock(side_effect=[None, asyncio.CancelledError()]),
        ),
        pytest.raises(asyncio.CancelledError),
    ):
        await leader._run()

    assert order == ["pause", "release"]
    assert not leader.is_leader
    scheduler.resume.assert_called_once()

    ensure.side_effect = None
    await tick_with(leader, make_conn(lock_granted=True))
    assert leader.is_leader
    assert scheduler.resume.call_count == 2
    await leader.stop()


async def test_cancelled_initial_registration_releases_lock(scheduler):
    conn = make_conn(lock_granted=True)
    leader = SchedulerLeader(
        scheduler, dsn="postgresql://test", ensure_jobs=Mock(side_effect=asyncio.CancelledError)
    )
    with pytest.raises(asyncio.CancelledError):
        await tick_with(leader, conn)
    conn.close.assert_awaited_once()
    scheduler.resume.assert_not_called()
    assert not leader.is_leader

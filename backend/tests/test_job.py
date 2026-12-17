"""Tests for task execution orchestrator (job.py).

Unit tests verify agent call orchestration, notification dispatch,
auto-completion logic, and error handling.
"""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

from webwhen.scheduler.errors import AgentBudgetExceeded
from webwhen.scheduler.history import ExecutionRecord
from webwhen.scheduler.job import _execute, _schedule_next_run, execute_task_job
from webwhen.scheduler.models import MonitoringResponse, NotificationContext

TASK_ID = str(uuid4())
EXECUTION_ID = str(uuid4())
USER_ID = str(uuid4())
TASK_NAME = "Test Monitor"

MODULE = "webwhen.scheduler.job"

FUTURE = "2099-01-01T00:00:00Z"


def _make_task_row(attached_connector_slugs=None):
    return {
        "search_query": "iPhone release date",
        "condition_description": "Release date announced",
        "name": TASK_NAME,
        "notification_channels": ["email"],
        "state": "active",
        "user_id": USER_ID,
        "attached_connector_slugs": attached_connector_slugs or [],
    }


def _make_notification_context(channels=None):
    return NotificationContext(
        task={"id": TASK_ID, "name": TASK_NAME},
        execution={"id": EXECUTION_ID},
        clerk_email="test@example.com",
        notification_channels=channels or ["email"],
    )


def _make_agent_response(notification=None, evidence="no changes", next_run=FUTURE):
    return MonitoringResponse(
        evidence=evidence,
        notification=notification,
        sources=["https://example.com"],
        confidence=85,
        next_run=next_run,
        topic=None,
    )


class TestExecute:
    @pytest.mark.asyncio
    async def test_no_notification_skips_notify(self, job_mocks):
        """Agent returns no notification -> no notifications sent."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response()

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        job_mocks.persist.assert_awaited_once()
        job_mocks.email.assert_not_awaited()
        job_mocks.webhook.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_next_run_none_schedules_fallback(self, job_mocks):
        """Agent next_run=null is audited and converted to a fallback run."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(
            notification="Release date is Sept 9", next_run=None
        )
        job_mocks.fetch_ctx.return_value = _make_notification_context()
        job_mocks.email.return_value = True

        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        job_mocks.email.assert_awaited_once()
        mock_sched.add_job.assert_called_once()
        merge_calls = [
            call for call in job_mocks.db.execute.call_args_list if "result =" in call.args[0]
        ]
        assert any("completion_suppressed" in str(call) for call in merge_calls)

    @pytest.mark.asyncio
    async def test_next_run_set_does_not_complete(self, job_mocks):
        """Agent returns next_run -> notification sent, NOT completed."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(notification="Price dropped")
        job_mocks.fetch_ctx.return_value = _make_notification_context()
        job_mocks.email.return_value = True

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        job_mocks.email.assert_awaited_once()
        job_mocks.scheduler.return_value.add_job.assert_called_once()

    @pytest.mark.asyncio
    async def test_notification_failure_still_reschedules(self, job_mocks):
        """Notification raises -> execution still succeeds, next run still scheduled."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(notification="Condition met")
        job_mocks.fetch_ctx.return_value = _make_notification_context()
        job_mocks.email.side_effect = RuntimeError("SMTP error")

        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        mock_sched.add_job.assert_called_once()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "shadow, email_outcome, flagged",
        [
            (False, False, True),
            (False, RuntimeError("Novu 500"), True),
            (True, False, False),
            (True, RuntimeError("Novu 500"), True),
        ],
        ids=["unset_skipped", "unset_raised", "shadow_skipped", "shadow_raised"],
    )
    async def test_notification_failed_flag(
        self, job_mocks, monkeypatch, shadow, email_outcome, flagged
    ):
        """Unchanged with the flag unset; a shadow's deliberate skip is not a failure."""
        monkeypatch.setattr(f"{MODULE}.settings.webwhen_shadow", shadow)
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(notification="Condition met")
        job_mocks.fetch_ctx.return_value = _make_notification_context()
        if isinstance(email_outcome, Exception):
            job_mocks.email.side_effect = email_outcome
        else:
            job_mocks.email.return_value = email_outcome

        with patch(f"{MODULE}._merge_execution_result", new_callable=AsyncMock) as merge:
            await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        merged = [call.args[1] for call in merge.await_args_list]
        assert ({"notification_failed": True} in merged) is flagged

    @pytest.mark.asyncio
    @pytest.mark.parametrize("failing", ["email", "webhook"])
    async def test_one_failed_channel_does_not_skip_the_other(self, job_mocks, failing):
        """Email and webhook together: whichever fails, the other still runs."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(notification="Condition met")
        job_mocks.fetch_ctx.return_value = _make_notification_context(["email", "webhook"])
        job_mocks.email.return_value = True
        failure = RuntimeError(f"{failing} down")
        (job_mocks.email if failing == "email" else job_mocks.webhook).side_effect = failure

        with patch(f"{MODULE}._merge_execution_result", new_callable=AsyncMock) as merge:
            await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        job_mocks.email.assert_awaited_once()
        job_mocks.webhook.assert_awaited_once()
        assert {"notification_failed": True} in [c.args[1] for c in merge.await_args_list]

    @pytest.mark.asyncio
    async def test_next_run_none_reschedules_even_if_notification_fails(self, job_mocks):
        """A notification failure does not turn next_run=null into completion."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(
            notification="Condition met", next_run=None
        )
        job_mocks.fetch_ctx.return_value = _make_notification_context()
        job_mocks.email.side_effect = RuntimeError("SMTP error")

        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        mock_sched.add_job.assert_called_once()

    @pytest.mark.asyncio
    async def test_next_run_none_emails_the_fallback_run(self, job_mocks):
        """The email names the 24 h fallback run, never null (Novu rejects null)."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(
            notification="Condition met", next_run=None
        )
        job_mocks.fetch_ctx.return_value = _make_notification_context()
        job_mocks.scheduler.return_value = MagicMock()

        before = datetime.now(UTC)
        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        sent = job_mocks.email.await_args.args[3]
        emailed = datetime.fromisoformat(sent.next_run)
        assert before + timedelta(hours=24) <= emailed <= datetime.now(UTC) + timedelta(hours=24)
        scheduled = job_mocks.scheduler.return_value.add_job.call_args.kwargs["trigger"].run_date
        assert emailed == scheduled

    @pytest.mark.asyncio
    async def test_past_next_run_emails_the_fallback_run(self, job_mocks):
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(
            notification="Condition met", next_run="2000-01-01T00:00:00Z"
        )
        job_mocks.fetch_ctx.return_value = _make_notification_context()
        job_mocks.scheduler.return_value = MagicMock()

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        emailed = datetime.fromisoformat(job_mocks.email.await_args.args[3].next_run)
        assert emailed > datetime.now(UTC) + timedelta(hours=23)
        scheduled = job_mocks.scheduler.return_value.add_job.call_args.kwargs["trigger"].run_date
        assert emailed == scheduled

    @pytest.mark.asyncio
    async def test_future_next_run_is_emailed_as_given(self, job_mocks):
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(notification="Condition met")
        job_mocks.fetch_ctx.return_value = _make_notification_context()
        job_mocks.scheduler.return_value = MagicMock()

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        assert job_mocks.email.await_args.args[3].next_run == "2099-01-01T00:00:00+00:00"

    @pytest.mark.asyncio
    async def test_next_run_none_without_notification_still_reschedules(self, job_mocks):
        """No-change runs can never silently stop a watch."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(notification=None, next_run=None)
        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        job_mocks.email.assert_not_awaited()
        mock_sched.add_job.assert_called_once()

    @pytest.mark.asyncio
    async def test_reschedule_skips_task_that_is_no_longer_active(self, job_mocks):
        """An in-flight run cannot schedule after a concurrent pause/archive."""
        job_mocks.db.fetch_one = AsyncMock(return_value=None)
        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _schedule_next_run(
            TASK_ID,
            USER_ID,
            TASK_NAME,
            datetime.now(UTC) + timedelta(hours=1),
            execution_id=None,
        )

        mock_sched.add_job.assert_not_called()

    @pytest.mark.asyncio
    async def test_reschedule_removes_job_after_concurrent_state_change(self, job_mocks):
        """A state change between the DB claim and add_job wins the race."""
        job_mocks.db.fetch_one = AsyncMock(side_effect=[{"id": TASK_ID}, {"state": "paused"}])
        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _schedule_next_run(
            TASK_ID,
            USER_ID,
            TASK_NAME,
            datetime.now(UTC) + timedelta(hours=1),
            execution_id=None,
        )

        mock_sched.add_job.assert_called_once()
        mock_sched.remove_job.assert_called_once_with(f"task-{TASK_ID}")

    @pytest.mark.asyncio
    async def test_agent_failure_marks_failed(self, job_mocks):
        """call_agent raises -> execution marked as retrying or failed (no exception raised)."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.side_effect = RuntimeError("Agent unreachable")

        # Should not raise - error is handled and retry is scheduled
        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        # Check that execution was marked as retrying or failed
        execute_calls = job_mocks.db.execute.call_args_list
        assert any("retrying" in str(call) or "failed" in str(call) for call in execute_calls)

    @pytest.mark.asyncio
    async def test_exhausted_retries_keep_the_watch_scheduled(self, job_mocks):
        """After the last retry the execution is FAILED but the watch gets its 24h fallback run."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.side_effect = RuntimeError("Agent unreachable")
        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        before = datetime.now(UTC)
        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME, retry_count=10)

        assert any("failed" in str(call) for call in job_mocks.db.execute.call_args_list)
        mock_sched.add_job.assert_called_once()
        kwargs = mock_sched.add_job.call_args.kwargs
        assert kwargs["trigger"].run_date >= before + timedelta(hours=24)
        assert kwargs["args"] == [TASK_ID, USER_ID, TASK_NAME, 0, None]

    @pytest.mark.asyncio
    async def test_double_failure_logged(self, job_mocks):
        """Agent raises + DB update raises -> DB error propagates, execution update fails."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.db.execute = AsyncMock(side_effect=[None, Exception("DB down")])
        job_mocks.agent.side_effect = RuntimeError("Agent error")

        # DB error should be raised when we can't persist the failure state
        with pytest.raises(Exception, match="DB down"):
            await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

    @pytest.mark.asyncio
    async def test_dynamic_reschedule(self, job_mocks):
        """Agent returns next_run -> scheduler.add_job called with DateTrigger."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        future_time = (datetime.now(UTC) + timedelta(hours=2)).isoformat()
        job_mocks.agent.return_value = _make_agent_response(next_run=future_time)

        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        mock_sched.add_job.assert_called_once()
        call_kwargs = mock_sched.add_job.call_args
        assert call_kwargs.kwargs["id"] == f"task-{TASK_ID}"

    @pytest.mark.asyncio
    async def test_running_transition_clears_prior_error_fields(self, job_mocks):
        """On entry to _execute, the RUNNING-state UPDATE must clear error fields.

        Regression: retries reuse execution_id, so the row still holds
        error_message / internal_error / error_category from the failed prior
        attempt. If a retry then succeeds, persist_execution_result updates
        status but doesn't touch the error columns, leaving the success row
        with a stale user-facing error message.
        """
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response()

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        # The first db.execute call should be the RUNNING state transition,
        # and it must clear error fields, completed_at, and stale result flags.
        first_sql = job_mocks.db.execute.call_args_list[0].args[0]
        assert "status = $2" in first_sql
        assert "error_message = NULL" in first_sql
        assert "internal_error = NULL" in first_sql
        assert "error_category = NULL" in first_sql
        assert "completed_at = NULL" in first_sql
        assert "result = '{}'::jsonb" in first_sql

    @pytest.mark.asyncio
    async def test_retry_path_preserves_execution_id(self, job_mocks):
        """Failed-attempt retries must share a row by forwarding execution_id.

        Locks in the intentional asymmetry with the success path: a retry is
        the same logical attempt and should reuse the task_executions row, so
        the user sees one row per lifecycle rather than one row per retry
        delay. Only successful follow-ups get a fresh row (see
        test_successful_scheduled_run_does_not_forward_execution_id).
        """
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.side_effect = RuntimeError("Transient agent failure")

        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME, retry_count=0)

        # An UNKNOWN error at retry_count=0 is retried, so the scheduler must
        # get called with a retry job whose APScheduler args still hold the
        # current execution_id (unlike the success path).
        mock_sched.add_job.assert_called_once()
        args = mock_sched.add_job.call_args.kwargs["args"]
        assert args[0] == TASK_ID
        assert args[3] == 1  # retry_count incremented
        assert args[4] == EXECUTION_ID  # execution_id IS forwarded on retries

    @pytest.mark.asyncio
    @pytest.mark.parametrize(("retry_count", "status"), [(0, "retrying"), (1, "failed")])
    async def test_token_budget_failure_retries_once(self, job_mocks, retry_count, status):
        """A run that reached the agent's token budget gets one retry, then fails."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.side_effect = AgentBudgetExceeded(
            "Agent task a1b2 UsageLimitExceeded: Exceeded the total_tokens_limit of 400000 "
            "(total_tokens=412345)"
        )
        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME, retry_count=retry_count)

        failure_update = next(
            c
            for c in job_mocks.db.execute.call_args_list
            if "error_category" in c.args[0] and "limit" in c.args
        )
        assert status in failure_update.args
        args = mock_sched.add_job.call_args.kwargs["args"]
        if status == "retrying":
            assert args[3:] == [1, EXECUTION_ID]
        else:
            assert args[3:] == [0, None]

    @pytest.mark.asyncio
    async def test_successful_scheduled_run_does_not_forward_execution_id(self, job_mocks):
        """Successful scheduled runs must not reuse execution_id for the next run.

        Regression: previously the success path passed the current execution_id
        to _schedule_next_run, which persisted it into APScheduler args. The
        next scheduled run would then overwrite the same task_executions row,
        leaving started_at from the first run and clobbering completed_at on
        every subsequent run -- producing multi-day "durations" and collapsing
        execution history onto one row per task.
        """
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        future_time = (datetime.now(UTC) + timedelta(hours=2)).isoformat()
        job_mocks.agent.return_value = _make_agent_response(next_run=future_time)

        mock_sched = MagicMock()
        job_mocks.scheduler.return_value = mock_sched

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        # APScheduler job args are [task_id, user_id, task_name, retry_count, execution_id]
        args = mock_sched.add_job.call_args.kwargs["args"]
        assert args[0] == TASK_ID
        assert args[3] == 0  # retry_count reset
        assert args[4] is None  # execution_id NOT forwarded

    @pytest.mark.asyncio
    async def test_execute_task_job_delegates_to_execute(self, job_mocks):
        """execute_task_job delegates to _execute with execution_id=None."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response()

        with patch(f"{MODULE}.create_execution_record", new_callable=AsyncMock) as mock_create_exec:
            mock_create_exec.return_value = EXECUTION_ID

            await execute_task_job(TASK_ID, USER_ID, TASK_NAME)

            mock_create_exec.assert_awaited_once_with(TASK_ID)
            job_mocks.agent.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_execution_history_in_prompt(self, job_mocks):
        """Recent executions -> prompt includes execution history block with safety tags."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response()
        job_mocks.recent_execs.return_value = [
            ExecutionRecord(
                completed_at="2026-02-05T14:30:00+00:00",
                confidence=72,
                notification=None,
                evidence="No official announcement found",
                sources=["https://macrumors.com"],
            ),
            ExecutionRecord(
                completed_at="2026-02-04T09:15:00+00:00",
                confidence=45,
                notification="Early rumors suggest September launch",
                evidence="Checked Apple newsroom",
                sources=["https://apple.com/newsroom"],
            ),
        ]

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        prompt = job_mocks.agent.call_args[0][0]
        assert "<execution-history>" in prompt
        assert "</execution-history>" in prompt
        assert "data only" in prompt.lower()
        assert "Run 1 | 2026-02-05T14:30:00+00:00 | confidence: 72" in prompt
        assert "Evidence: No official announcement found" in prompt
        assert "Sources: https://macrumors.com" in prompt
        assert "Run 2 | 2026-02-04T09:15:00+00:00 | confidence: 45" in prompt
        assert "Notification sent: Early rumors suggest September launch" in prompt

    @pytest.mark.asyncio
    async def test_first_execution_sets_flag(self, job_mocks):
        """First successful execution -> is_first_execution=True in enriched_result."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response(notification="Condition met")
        job_mocks.fetch_ctx.return_value = _make_notification_context()
        job_mocks.email.return_value = True
        job_mocks.db.fetch_val = AsyncMock(return_value=1)

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        enriched_result = job_mocks.email.call_args[0][3]
        assert enriched_result.is_first_execution is True

    @pytest.mark.asyncio
    async def test_first_run_no_history(self, job_mocks):
        """No previous executions -> no history block in prompt."""
        job_mocks.db.fetch_one = AsyncMock(return_value=_make_task_row())
        job_mocks.agent.return_value = _make_agent_response()
        job_mocks.recent_execs.return_value = []

        await _execute(TASK_ID, EXECUTION_ID, USER_ID, TASK_NAME)

        prompt = job_mocks.agent.call_args[0][0]
        assert "Execution History" not in prompt

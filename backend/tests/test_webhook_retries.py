"""Retry orchestration uses fake persistence and HTTP MockTransport only."""

import asyncio
import copy
import json
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from apscheduler.schedulers.asyncio import AsyncIOScheduler

from webwhen.notifications import webhook_delivery
from webwhen.notifications.webhook import WebhookDeliveryService, WebhookPayload, WebhookSignature
from webwhen.notifications.webhook_delivery import WebhookDeliveryOwner, resolve_config
from webwhen.scheduler import webhook_retries


@pytest.fixture
def task_config():
    return {
        "id": uuid4(),
        "notification_channels": ["webhook"],
        "webhook_url": "https://receiver.example/webhook",
        "webhook_secret": "sandbox-secret",
        "notifications": [{"type": "webhook", "headers": {"Authorization": "sandbox-token"}}],
    }


@pytest.fixture
def payload():
    return WebhookPayload(
        id=str(uuid4()), event_type="task.condition_met", created_at=123, data={"answer": "yes"}
    )


@pytest.fixture
def harness(task_config, payload, monkeypatch):
    requests = []
    clients = []

    def transport(request):
        requests.append(request)
        return httpx.Response(200)

    def init_client(self):
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
        clients.append(self.client)

    monkeypatch.setattr(WebhookDeliveryService, "__init__", init_client)
    db = AsyncMock()
    db.fetch_one.return_value = task_config
    owner = WebhookDeliveryOwner(db)
    owner.repository = AsyncMock()
    owner.repository.finish.return_value = True
    delivery = {
        "id": uuid4(),
        "task_id": task_config["id"],
        "execution_id": payload.id,
        "webhook_url": task_config["webhook_url"],
        "config_hash": resolve_config(task_config).fingerprint,
        # asyncpg JSONB normally arrives as text; also exercise decoded JSON below.
        "payload": payload.model_dump_json(),
        "attempt_number": 1,
        "lease_token": uuid4(),
    }
    owner.repository.enqueue.return_value = delivery
    owner.repository.claim.return_value = delivery
    return owner, delivery, requests, clients


async def test_persist_before_first_post(harness, task_config, payload):
    owner, delivery, requests, clients = harness

    async def enqueue(*args):
        assert not requests
        assert args[3] == payload.model_dump_json()
        return delivery

    async def claim(delivery_id):
        owner.repository.enqueue.assert_awaited_once()
        assert not requests
        assert delivery_id == delivery["id"]
        return delivery

    owner.repository.enqueue.side_effect = enqueue
    owner.repository.claim.side_effect = claim
    await owner.enqueue_and_send(task_config, payload.id, payload)
    assert len(requests) == 1
    assert clients[0].is_closed
    assert owner.repository.finish.call_args.kwargs["success"] is True
    assert owner.repository.finish.call_args.kwargs["next_retry_at"] is None


async def test_existing_or_inflight_event_is_not_sent_twice(harness, task_config, payload):
    owner, _, requests, _ = harness
    owner.repository.claim.return_value = None
    await owner.enqueue_and_send(task_config, payload.id, payload)
    assert not requests


async def test_retry_keeps_identity_payload_and_refreshes_signature(harness, payload, monkeypatch):
    owner, delivery, requests, _ = harness
    now = 1800000000
    monkeypatch.setattr("webwhen.notifications.webhook.time.time", lambda: now)
    assert await owner.send_claim(delivery)
    now += 60
    delivery["attempt_number"] = 2
    delivery["payload"] = json.loads(delivery["payload"])
    assert await owner.send_claim(delivery)
    first, second = requests
    assert json.loads(first.content) == json.loads(second.content) == payload.model_dump()
    for request in requests:
        assert request.headers["X-Webwhen-Delivery"] == payload.id
        assert request.headers["X-Webwhen-Event"] == "task.condition_met"
        assert request.headers["Authorization"] == "sandbox-token"
        assert WebhookSignature.verify(
            request.content.decode(), request.headers["X-Webwhen-Signature"], "sandbox-secret"
        )
    assert first.headers["X-Webwhen-Signature"] != second.headers["X-Webwhen-Signature"]


async def test_custom_headers_cannot_replace_existing_delivery_contract(
    harness, task_config, payload
):
    owner, delivery, requests, _ = harness
    task_config["notifications"][0]["headers"].update(
        {"x-webwhen-delivery": "other-event", "content-type": "text/plain"}
    )
    delivery["config_hash"] = resolve_config(task_config).fingerprint
    assert await owner.send_claim(delivery)
    assert requests[0].headers["X-Webwhen-Delivery"] == payload.id
    assert requests[0].headers["Content-Type"] == "application/json"


@pytest.mark.parametrize("attempt,delay", [(1, 60), (2, 300), (3, 900), (4, None)])
@pytest.mark.parametrize("outcome", [500, 400, "timeout"])
async def test_failure_backoff_and_exhaustion(harness, monkeypatch, attempt, delay, outcome):
    owner, delivery, _, _ = harness
    delivery["attempt_number"] = attempt

    async def fail(request):
        if outcome == "timeout":
            raise httpx.ReadTimeout("sandbox timeout")
        return httpx.Response(outcome, text="sandbox failure")

    def init_client(self):
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(fail))

    monkeypatch.setattr(WebhookDeliveryService, "__init__", init_client)
    before = datetime.now(UTC)
    assert not await owner.send_claim(delivery)
    result = owner.repository.finish.call_args.kwargs
    assert result["success"] is False
    assert result["http_status"] == (None if outcome == "timeout" else outcome)
    if delay is None:
        assert result["next_retry_at"] is None
    else:
        due = result["next_retry_at"]
        assert before + timedelta(seconds=delay) <= due
        assert due <= datetime.now(UTC) + timedelta(seconds=delay)


@pytest.mark.parametrize("change", ["url", "secret", "headers", "channel", "missing"])
async def test_config_change_cancels_without_post(harness, task_config, change):
    owner, delivery, requests, _ = harness
    changed = copy.deepcopy(task_config)
    if change == "url":
        changed["webhook_url"] = "https://different.example/webhook"
    elif change == "secret":
        changed["webhook_secret"] = "rotated-sandbox-secret"
    elif change == "headers":
        changed["notifications"][0]["headers"]["Authorization"] = "rotated-token"
    elif change == "channel":
        changed["notification_channels"] = ["email"]
    else:
        changed = None
    owner.db.fetch_one.return_value = changed
    assert not await owner.send_claim(delivery)
    assert not requests
    result = owner.repository.finish.call_args.kwargs
    assert "configuration" in result["error"]
    assert result.get("next_retry_at") is None


def test_inherited_disabled_config_and_source_change(task_config):
    original = resolve_config(task_config)
    task_config.update(
        user_webhook_url=task_config.pop("webhook_url"),
        user_webhook_secret=task_config.pop("webhook_secret"),
        user_webhook_enabled=True,
    )
    assert resolve_config(task_config).fingerprint != original.fingerprint
    task_config["user_webhook_enabled"] = False
    assert resolve_config(task_config) is None


async def test_invalid_stored_payload_terminalizes_without_post(harness):
    owner, delivery, requests, _ = harness
    delivery["payload"] = "{broken"
    assert not await owner.send_claim(delivery)
    assert not requests
    assert owner.repository.finish.call_args.kwargs["error"] == "Stored webhook payload is invalid"


async def test_first_failure_still_raises_notification_error(harness, task_config, payload):
    owner, _, _, _ = harness
    owner.send_claim = AsyncMock(return_value=False)
    with pytest.raises(RuntimeError, match="Webhook delivery failed"):
        await owner.enqueue_and_send(task_config, payload.id, payload)


async def test_unset_flag_posts_and_schedules_retry(harness, task_config, payload, monkeypatch):
    owner, delivery, requests, _ = harness
    monkeypatch.setattr(webhook_delivery.settings, "webwhen_shadow", False)

    await owner.enqueue_and_send(task_config, payload.id, payload)
    assert len(requests) == 1
    assert owner.repository.finish.call_args.kwargs["success"] is True

    def init_failing(self):
        self.client = httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: httpx.Response(500))
        )

    monkeypatch.setattr(WebhookDeliveryService, "__init__", init_failing)
    assert not await owner.send_claim(delivery)
    assert owner.repository.finish.call_args.kwargs["next_retry_at"] is not None


async def test_shadow_records_event_without_post_retry_or_failure(
    harness, task_config, payload, monkeypatch
):
    owner, _, requests, _ = harness
    monkeypatch.setattr(webhook_delivery.settings, "webwhen_shadow", True)

    await owner.enqueue_and_send(task_config, payload.id, payload)

    owner.repository.enqueue.assert_awaited_once()
    assert not requests
    finish = owner.repository.finish.call_args.kwargs
    assert finish["success"] is False
    assert finish.get("next_retry_at") is None
    assert finish["error"] == webhook_delivery.SHADOW_NOT_SENT


async def test_shadow_retry_sweep_never_posts(harness, monkeypatch):
    owner, delivery, requests, _ = harness
    monkeypatch.setattr(webhook_delivery.settings, "webwhen_shadow", True)

    assert not await owner.send_claim(delivery)
    assert not requests


async def test_post_success_then_db_failure_does_not_resend(harness):
    owner, delivery, requests, clients = harness
    owner.repository.finish.side_effect = RuntimeError("sandbox database unavailable")
    with pytest.raises(RuntimeError, match="database unavailable"):
        await owner.send_claim(delivery)
    assert len(requests) == 1
    assert clients[0].is_closed


async def test_cancellation_leaves_claim_for_recovery_and_closes_client(harness, monkeypatch):
    owner, delivery, _, clients = harness
    started = asyncio.Event()

    async def block(request):
        started.set()
        await asyncio.Event().wait()

    def init_client(self):
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(block))
        clients.append(self.client)

    monkeypatch.setattr(WebhookDeliveryService, "__init__", init_client)
    job = asyncio.create_task(owner.send_claim(delivery))
    await asyncio.wait_for(started.wait(), timeout=1)
    job.cancel()
    with pytest.raises(asyncio.CancelledError):
        await job
    assert clients[-1].is_closed
    owner.repository.finish.assert_not_awaited()


async def test_total_deadline_is_retryable(harness, monkeypatch):
    owner, delivery, requests, _ = harness
    monkeypatch.setattr(webhook_delivery, "SEND_DEADLINE_SECONDS", 0.001)

    async def slow_config(*args):
        await asyncio.Event().wait()

    owner.db.fetch_one.side_effect = slow_config
    assert not await owner.send_claim(delivery)
    assert not requests
    result = owner.repository.finish.call_args.kwargs
    assert result["error"] == "Webhook delivery deadline exceeded"
    assert result["next_retry_at"] is not None


async def test_stale_completion_is_not_reported_as_success(harness):
    owner, delivery, _, _ = harness
    owner.repository.finish.return_value = False
    assert not await owner.send_claim(delivery)


async def test_sweep_is_bounded_and_claims_just_before_each_send(monkeypatch):
    owner = AsyncMock()
    count = 0

    async def claim():
        assert owner.send_claim.await_count == count
        return {"id": count}

    async def send(delivery):
        nonlocal count
        assert delivery["id"] == count
        count += 1

    owner.repository.claim.side_effect = claim
    owner.send_claim.side_effect = send
    monkeypatch.setattr(webhook_retries, "WebhookDeliveryOwner", lambda db: owner)
    await webhook_retries.retry_webhook_deliveries()
    owner.repository.expire_exhausted.assert_awaited_once()
    assert count == webhook_retries.BATCH_SIZE


async def test_sweep_stops_after_unexpected_failure(monkeypatch):
    owner = AsyncMock()
    owner.send_claim.side_effect = RuntimeError("sandbox failure")
    monkeypatch.setattr(webhook_retries, "WebhookDeliveryOwner", lambda db: owner)
    await webhook_retries.retry_webhook_deliveries()
    owner.repository.claim.assert_awaited_once()
    owner.send_claim.assert_awaited_once()


async def test_job_reconciliation_does_not_postpone_existing_run():
    scheduler = AsyncIOScheduler()
    scheduler.start(paused=True)
    try:
        webhook_retries.ensure_webhook_retry_job(scheduler)
        first = scheduler.get_job(webhook_retries.JOB_ID)
        expected = first.next_run_time

        webhook_retries.ensure_webhook_retry_job(scheduler)
        assert scheduler.get_job(webhook_retries.JOB_ID).next_run_time == expected

        scheduler.remove_job(webhook_retries.JOB_ID)
        webhook_retries.ensure_webhook_retry_job(scheduler)
        assert scheduler.get_job(webhook_retries.JOB_ID) is not None
    finally:
        scheduler.shutdown(wait=False)
        await asyncio.sleep(0)

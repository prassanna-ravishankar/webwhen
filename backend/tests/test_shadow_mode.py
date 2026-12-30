"""WEBWHEN_SHADOW contract: unset changes nothing; set, nothing leaves, whatever is configured.

Webhook delivery is covered beside its harness in test_webhook_retries.py and memory
hygiene in test_memory_hygiene.py.
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import httpx
import pytest
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from fastapi import BackgroundTasks, HTTPException, Request

from webwhen.access.auth_provider import ProductionAuthProvider
from webwhen.api.main import SHARED_MEMORY_JOB_IDS, register_shared_memory_jobs
from webwhen.api.routers.admin_routes.research import admin_run_research
from webwhen.api.routers.email_verification import VerificationRequest, send_verification_email
from webwhen.api.routers.webhooks import WebhookTestRequest
from webwhen.api.routers.webhooks import test_webhook as webhook_test_handler
from webwhen.connectors import client as composio
from webwhen.core import redis as redis_module
from webwhen.core.config import settings
from webwhen.lib import posthog as posthog_lib
from webwhen.notifications.novu_service import NovuService
from webwhen.scheduler import research


@pytest.fixture
def keys_configured(monkeypatch):
    """Production-like configuration: every outbound integration has a key."""
    monkeypatch.setattr(settings, "novu_secret_key", "novu-key")
    monkeypatch.setattr(settings, "posthog_api_key", "phc-key")
    monkeypatch.setattr(settings, "posthog_enabled", True)
    monkeypatch.setattr(posthog_lib, "_posthog_client", None)
    posthog_client = MagicMock()
    monkeypatch.setattr(posthog_lib, "Posthog", MagicMock(return_value=posthog_client))
    monkeypatch.setattr(settings, "clerk_secret_key", "sk_live_key")
    monkeypatch.setattr(settings, "composio_api_key", "composio-key")
    monkeypatch.setattr(settings, "redis_host", "redis.internal")
    return posthog_client


def rate_limited_request() -> Request:
    return Request(
        scope={
            "type": "http",
            "method": "POST",
            "path": "/",
            "headers": [],
            "client": ("127.0.0.1", 1),
        }
    )


@pytest.fixture
def receiver(monkeypatch):
    """Records every webhook POST; answers 204."""
    post = AsyncMock(return_value=httpx.Response(204))
    monkeypatch.setattr(httpx.AsyncClient, "post", post)
    return post


async def call_webhook_test_endpoint():
    user = MagicMock(id=uuid4())
    body = WebhookTestRequest(webhook_url="https://receiver.example/hook", webhook_secret="s")
    return await webhook_test_handler(rate_limited_request(), body, user)


def novu_with_recording_client() -> tuple[NovuService, AsyncMock]:
    service = NovuService()
    trigger = AsyncMock(return_value=SimpleNamespace(result=SimpleNamespace(transaction_id="t1")))
    if service._client is not None:
        service._client = SimpleNamespace(trigger_async=trigger)
    return service, trigger


class TestFlagUnset:
    @pytest.fixture(autouse=True)
    def unset(self, monkeypatch, keys_configured):
        monkeypatch.setattr(settings, "webwhen_shadow", False)

    async def test_novu_sends(self):
        service, trigger = novu_with_recording_client()

        result = await service._trigger("workflow", "user@example.com", {})

        assert result.success is True
        trigger.assert_awaited_once()

    def test_posthog_captures(self, keys_configured):
        posthog_lib.capture("u1", "task_execution_completed")

        keys_configured.capture.assert_called_once()

    def test_research_and_hygiene_are_scheduled(self):
        scheduler = AsyncIOScheduler()

        register_shared_memory_jobs(scheduler)

        assert {job.id for job in scheduler.get_jobs()} == set(SHARED_MEMORY_JOB_IDS)

    async def test_webhook_test_endpoint_posts(self, receiver):
        result = await call_webhook_test_endpoint()

        assert result["success"] is True
        receiver.assert_awaited_once()

    def test_clerk_client_is_created(self):
        assert ProductionAuthProvider().clerk_client is not None


class TestFlagSetWinsOverKeys:
    @pytest.fixture(autouse=True)
    def shadow(self, monkeypatch, keys_configured):
        monkeypatch.setattr(settings, "webwhen_shadow", True)

    async def test_novu_skips_with_a_key(self):
        service, trigger = novu_with_recording_client()

        result = await service._trigger("workflow", "user@example.com", {})

        assert result.skipped is True
        assert result.success is False
        trigger.assert_not_awaited()

    def test_posthog_captures_nothing_with_a_key(self, keys_configured):
        posthog_lib.capture("u1", "task_execution_completed")

        assert posthog_lib.get_posthog() is None
        keys_configured.capture.assert_not_called()

    def test_shared_memory_jobs_are_removed_not_scheduled(self, monkeypatch):
        scheduler = AsyncIOScheduler()
        monkeypatch.setattr(settings, "webwhen_shadow", False)
        register_shared_memory_jobs(scheduler)  # as persisted by a production copy
        monkeypatch.setattr(settings, "webwhen_shadow", True)

        register_shared_memory_jobs(scheduler)

        assert scheduler.get_jobs() == []

    async def test_webhook_test_endpoint_never_posts(self, receiver):
        with pytest.raises(HTTPException) as raised:
            await call_webhook_test_endpoint()

        assert raised.value.status_code == 400
        assert "Shadow mode" in raised.value.detail
        receiver.assert_not_awaited()

    async def test_email_verification_creates_and_logs_no_code(self):
        db = MagicMock()
        body = VerificationRequest(email="someone@example.com")
        with patch(
            "webwhen.api.routers.email_verification.EmailVerificationService.create_verification",
            new_callable=AsyncMock,
        ) as create:
            with pytest.raises(HTTPException) as raised:
                await send_verification_email(body, rate_limited_request(), MagicMock(), db)

        assert raised.value.status_code == 503
        create.assert_not_awaited()
        db.acquire.assert_not_called()

    async def test_composio_is_unreachable_with_a_key(self):
        with patch.object(composio, "Composio") as sdk:
            with pytest.raises(composio.ComposioClientError, match="shadow"):
                await composio.initiate_connection("u1", "github")

        sdk.assert_not_called()

    async def test_clerk_session_tokens_are_never_verified(self):
        with patch("webwhen.access.auth_provider.verify_token") as verify:
            with pytest.raises(HTTPException) as raised:
                await ProductionAuthProvider()._verify_clerk_token("eyJ.session.jwt", MagicMock())

        assert raised.value.status_code == 503
        verify.assert_not_called()

    def test_clerk_has_no_client_with_a_key(self):
        assert ProductionAuthProvider().clerk_client is None

    async def test_redis_view_counting_never_connects(self, monkeypatch):
        connect = MagicMock()
        monkeypatch.setattr(redis_module.redis, "Redis", connect)
        client = redis_module.RedisClient()

        await client.connect()

        assert client.client is None
        connect.assert_not_called()

    async def test_research_reads_nothing_and_calls_no_agent(self):
        # Covers the cron, a job copied from production's store, and the admin trigger.
        with (
            patch.object(research, "db") as db,
            patch.object(research, "call_research_agent", new_callable=AsyncMock) as agent,
        ):
            await research.run_research()

        assert db.mock_calls == []
        agent.assert_not_awaited()

    async def test_admin_research_trigger_is_refused(self):
        background = BackgroundTasks()

        with pytest.raises(HTTPException) as raised:
            await admin_run_research(background, MagicMock())

        assert raised.value.status_code == 409
        assert background.tasks == []

"""WEBWHEN_SHADOW contract: unset changes nothing; set, nothing leaves, whatever is configured.

Webhook delivery is covered beside its harness in test_webhook_retries.py and memory
hygiene in test_memory_hygiene.py.
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from apscheduler.schedulers.asyncio import AsyncIOScheduler

from webwhen.api.main import SHARED_MEMORY_JOB_IDS, register_shared_memory_jobs
from webwhen.core.config import settings
from webwhen.lib import posthog as posthog_lib
from webwhen.notifications.novu_service import NovuService


@pytest.fixture
def keys_configured(monkeypatch):
    """Production-like configuration: every outbound integration has a key."""
    monkeypatch.setattr(settings, "novu_secret_key", "novu-key")
    monkeypatch.setattr(settings, "posthog_api_key", "phc-key")
    monkeypatch.setattr(settings, "posthog_enabled", True)
    monkeypatch.setattr(posthog_lib, "_posthog_client", None)
    posthog_client = MagicMock()
    monkeypatch.setattr(posthog_lib, "Posthog", MagicMock(return_value=posthog_client))
    return posthog_client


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

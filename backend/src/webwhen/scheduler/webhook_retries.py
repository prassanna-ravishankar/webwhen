"""Bounded sweep of durable deliveries, run by the existing scheduler leader."""

import logging

from apscheduler.schedulers.base import BaseScheduler

from webwhen.core.database import db
from webwhen.notifications.webhook_delivery import WebhookDeliveryOwner

logger = logging.getLogger(__name__)
BATCH_SIZE = 10
JOB_ID = "retry-webhook-deliveries"


def ensure_webhook_retry_job(scheduler: BaseScheduler) -> None:
    """Leader-only reconciliation; never postpone an existing job's next run."""
    if scheduler.get_job(JOB_ID) is None:
        scheduler.add_job(
            retry_webhook_deliveries,
            trigger="interval",
            seconds=30,
            id=JOB_ID,
            replace_existing=True,
        )


async def retry_webhook_deliveries() -> None:
    owner = WebhookDeliveryOwner(db)
    try:
        await owner.repository.expire_exhausted()
        for _ in range(BATCH_SIZE):
            claim = await owner.repository.claim()
            if claim is None:
                break
            await owner.send_claim(claim)
    except Exception:
        # Stop on DB/unexpected failures. The durable lease recovers the claim;
        # never immediately repeat a POST whose outcome could be unknown.
        logger.exception("Webhook delivery sweep interrupted; claims recover after expiry")

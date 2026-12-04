"""Bounded sweep of durable deliveries, run by the existing scheduler leader."""

import logging

from webwhen.core.database import db
from webwhen.notifications.webhook_delivery import WebhookDeliveryOwner

logger = logging.getLogger(__name__)
BATCH_SIZE = 10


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

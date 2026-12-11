"""Own first sends and retries without rerunning monitoring or email delivery."""

import asyncio
import hashlib
import json
from dataclasses import dataclass
from uuid import UUID

from pydantic import ValidationError

from webwhen.core.config import settings
from webwhen.core.database import Database
from webwhen.notifications.webhook import WebhookDeliveryService, WebhookPayload
from webwhen.repositories.webhook import WebhookRepository

SEND_DEADLINE_SECONDS = 15  # Well below the repository's 60s claim lease.
SHADOW_NOT_SENT = "Shadow mode: recorded, not sent"


@dataclass(frozen=True)
class DeliveryConfig:
    url: str
    secret: str
    headers: dict[str, str]
    source: str

    @property
    def fingerprint(self) -> str:
        # Detect secret/header rotation without persisting extra credentials.
        value = json.dumps(
            [self.url, self.secret, self.headers, self.source],
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(value.encode()).hexdigest()


def resolve_config(task: dict) -> DeliveryConfig | None:
    """Resolve current settings, using the same task-over-user precedence as sends."""
    if "webhook" not in (task.get("notification_channels") or []):
        return None
    url = task.get("webhook_url") or task.get("user_webhook_url")
    secret = task.get("webhook_secret") or task.get("user_webhook_secret")
    if not url or not secret:
        return None
    if not task.get("webhook_url") and not task.get("user_webhook_enabled"):
        return None
    notifications = task.get("notifications") or []
    if isinstance(notifications, str):
        notifications = json.loads(notifications)
    headers = next(
        (n.get("headers") or {} for n in notifications if n.get("type") == "webhook"), {}
    )
    source = ":".join(
        "task" if task.get(field) else "user" for field in ("webhook_url", "webhook_secret")
    )
    return DeliveryConfig(url=url, secret=secret, headers=headers, source=source)


class WebhookDeliveryOwner:
    def __init__(self, db: Database):
        self.db = db
        self.repository = WebhookRepository(db)

    async def enqueue_and_send(
        self, task: dict, execution_id: str, payload: WebhookPayload
    ) -> None:
        config = resolve_config(task)
        if config is None:
            raise RuntimeError("Webhook configuration is missing or disabled")
        row = await self.repository.enqueue(
            UUID(str(task["id"])),
            UUID(execution_id),
            config.url,
            payload.model_dump_json(),
            config.fingerprint,
        )
        claim = await self.repository.claim(row["id"])
        if claim is not None and settings.webwhen_shadow:
            # The enqueued row is the shadow's outbox; close it without a POST.
            await self.send_claim(claim)
            return
        if claim is not None and not await self.send_claim(claim):
            # Preserve the monitoring execution's initial notification-failure flag.
            raise RuntimeError("Webhook delivery failed; see delivery history")

    async def send_claim(self, delivery: dict) -> bool:
        """Use the immutable stored event, current matching settings and fresh HMAC."""
        if settings.webwhen_shadow:
            # Terminal, with no retry: a shadow never contacts a receiver.
            await self.repository.finish(delivery, success=False, error=SHADOW_NOT_SENT)
            return False
        try:
            raw_payload = delivery["payload"]
            if isinstance(raw_payload, str):
                raw_payload = json.loads(raw_payload)
            payload = WebhookPayload.model_validate(raw_payload)
        except (ValueError, TypeError, ValidationError):
            await self.repository.finish(
                delivery, success=False, error="Stored webhook payload is invalid"
            )
            return False

        service = None
        signature = None
        http_status = None
        try:
            async with asyncio.timeout(SEND_DEADLINE_SECONDS):
                task = await self.db.fetch_one(
                    """
                    SELECT t.*, u.webhook_url AS user_webhook_url,
                           u.webhook_secret AS user_webhook_secret,
                           u.webhook_enabled AS user_webhook_enabled
                    FROM tasks t JOIN users u ON u.id = t.user_id
                    WHERE t.id = $1
                    """,
                    delivery["task_id"],
                )
                try:
                    config = resolve_config(dict(task)) if task else None
                except (ValueError, TypeError, AttributeError):
                    config = None
                if (
                    config is None
                    or config.url != delivery["webhook_url"]
                    or config.fingerprint != delivery["config_hash"]
                ):
                    await self.repository.finish(
                        delivery, success=False, error="Webhook configuration changed or removed"
                    )
                    return False
                service = WebhookDeliveryService()
                success, http_status, error, signature = await service.deliver(
                    delivery["webhook_url"],
                    payload,
                    config.secret,
                    attempt=delivery["attempt_number"],
                    custom_headers=config.headers,
                )
        except TimeoutError:
            success, error = False, "Webhook delivery deadline exceeded"
        finally:
            if service is not None:
                await service.close()

        next_retry = (
            None
            if success
            else WebhookDeliveryService.get_next_retry_time(delivery["attempt_number"])
        )
        completed = await self.repository.finish(
            delivery,
            success=success,
            http_status=http_status,
            error=error,
            signature=signature,
            next_retry_at=next_retry,
        )
        return success and completed

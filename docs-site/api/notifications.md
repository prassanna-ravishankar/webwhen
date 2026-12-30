---
description: Notifications API reference. View notification send history and per-watch trigger filtering.
---

# Notifications API

View notification send history and per-watch trigger filtering.

::: tip Naming during the transition
URLs still address watches as `tasks` (`/api/v1/tasks/{task_id}/notifications`). The rename to `webwhen` is a later phase.
:::

## Overview

webwhen has three notification-related endpoints:

1. **`GET /api/v1/notifications/sends`** — global notification send history (email/webhook delivery records).
2. **`GET /api/v1/tasks/{task_id}/notifications`** — per-watch: executions where the condition was met.
3. **`GET` and `PUT /api/v1/notifications/email-preferences`** — whether webwhen emails you.

## Endpoints

### Notification send history

View the delivery history of email and webhook notifications across all your watches. Tracks actual send attempts, not just condition matches.

**Endpoint:** `GET /api/v1/notifications/sends`

**Headers:**
```
Authorization: Bearer {api_key}
```

**Query parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `notification_type` | string | Filter by `email` or `webhook` |
| `task_id` | string | Filter by a specific watch UUID |
| `limit` | integer | Max results (default: 50) |
| `offset` | integer | Pagination offset (default: 0) |

**Response:** `200 OK`

```json
{
  "sends": [
    {
      "id": "880e8400-e29b-41d4-a716-446655440000",
      "user_id": "550e8400-e29b-41d4-a716-446655440000",
      "task_id": "660e8400-e29b-41d4-a716-446655440000",
      "execution_id": "770e8400-e29b-41d4-a716-446655440000",
      "recipient": "user@example.com",
      "notification_type": "email",
      "status": "sent",
      "error_message": null,
      "created_at": "2025-01-15T09:00:10Z"
    }
  ],
  "total": 42
}
```

**Examples:**
```bash
# Get all notification sends
curl -X GET https://api.webwhen.ai/api/v1/notifications/sends \
  -H "Authorization: Bearer sk_..."

# Filter by type
curl -X GET "https://api.webwhen.ai/api/v1/notifications/sends?notification_type=webhook" \
  -H "Authorization: Bearer sk_..."

# Filter by watch
curl -X GET "https://api.webwhen.ai/api/v1/notifications/sends?task_id=660e8400..." \
  -H "Authorization: Bearer sk_..."

# Paginate
curl -X GET "https://api.webwhen.ai/api/v1/notifications/sends?limit=10&offset=20" \
  -H "Authorization: Bearer sk_..."
```

### Notification send object

| Field | Type | Description |
|-------|------|-------------|
| `id` | UUID | Send record ID |
| `user_id` | UUID | Watch owner |
| `task_id` | UUID | Associated watch |
| `execution_id` | UUID | Execution that triggered the send |
| `recipient` | string | Email address (for email type) |
| `notification_type` | string | `email` or `webhook` |
| `status` | string | Delivery status |
| `error_message` | string/null | Error if delivery failed |
| `created_at` | timestamp | When the send was attempted |

### Per-watch trigger feed

Get executions where the condition was met for a specific watch. This is a filtered view of the [Executions API](/api/executions).

**Endpoint:** `GET /api/v1/tasks/{task_id}/notifications`

See [Executions API — Per-watch trigger feed](/api/executions#per-watch-trigger-feed) for details.

### Email preferences

Turn watch emails on or off for your account. Off stops every email about your watches, to any address. Webhooks and verification codes still send. The unsubscribe link in each email turns the same setting off.

**Endpoints:** `GET /api/v1/notifications/email-preferences`, `PUT /api/v1/notifications/email-preferences`

**Request body (`PUT`) and response:**

```json
{ "watch_emails": false }
```

## Difference between the endpoints

| Feature | `/notifications/sends` | `/tasks/{id}/notifications` |
|---------|------------------------|-----------------------------|
| Scope | All watches | Single watch |
| What it tracks | Email/webhook delivery attempts | Executions where the condition was met |
| Response type | Send records with delivery status | Execution objects with results |
| Use case | Audit notification delivery | View what triggered |

## Webhook delivery and retries

Webhook delivery history is available separately at `GET /api/v1/webhooks/deliveries`
(with optional `task_id` and `limit`). Each row represents one event's
latest delivery outcome, including `attempt_number`, `http_status`, `delivered_at`,
`failed_at` and `error_message`.

New webhook events are saved before their first immediate delivery attempt. Failed
HTTP responses (including non-2xx responses) and transport failures retry after
approximately 1, 5 and 15 minutes, with a maximum of four claimed attempts including
the initial attempt. Scheduler polling or downtime can delay those attempts. A
process crash after claiming can consume an attempt without sending a request.
Historical delivery records are retained and are not automatically replayed.

The payload's `id` and the existing `X-Webwhen-Delivery` header stay the same across
attempts; the signature and signing timestamp are generated for each request.
Receivers should deduplicate using the event ID: a timeout or process crash can
leave delivery outcome unknown and cause a duplicate. Delivery is not guaranteed.

Queued events are never redirected to a new webhook configuration. Before each
attempt, a removed webhook channel or a current effective URL, secret or custom
headers that no longer match the queued configuration stops pending delivery.
Disabling an inherited user webhook also stops it. A change
cannot recall a request already in flight. Pausing future watch checks does not
cancel delivery of an event that has already occurred.

Retries update the delivery record; they do not rerun the watch or resend email.
An execution's initial `notification_failed` flag remains historical even if a
later webhook attempt succeeds. Use webhook delivery history for the final outcome.

## Next steps

- See the [Executions API](/api/executions) for full execution history
- Check the [Watches API](/api/tasks) for watch management
- Read the [Error Handling](/api/errors) guide

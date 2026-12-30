"""What moves from Postgres to D1, column by column.

Mirrors cloudflare/webwhen/migrations/0001_init.sql. A test checks the two
agree, and the copy refuses an export holding any table or column not listed
here, so nothing is left behind silently.

Kinds:
    uuid        lowercase text
    text        text
    int         integer
    bool        true/false (0/1 in D1)
    ts          timestamptz, canonical UTC 2026-12-14T09:07:00.000000Z
    json        jsonb (JSON text in D1)
    text_array  text[] (JSON array text in D1)
"""

from dataclasses import dataclass, field


@dataclass(frozen=True)
class Table:
    pk: str
    columns: dict[str, str]
    # Foreign keys loaded in a second pass: circular or self references.
    deferred: tuple[str, ...] = field(default=())


TABLES: dict[str, Table] = {
    "users": Table(
        pk="id",
        columns={
            "id": "uuid",
            "clerk_user_id": "text",
            "email": "text",
            "is_active": "bool",
            "created_at": "ts",
            "updated_at": "ts",
            "verified_notification_emails": "text_array",
            "webhook_url": "text",
            "webhook_secret": "text",
            "webhook_enabled": "bool",
            "first_name": "text",
            "username": "text",
            "has_seen_welcome": "bool",
        },
    ),
    "tasks": Table(
        pk="id",
        columns={
            "id": "uuid",
            "user_id": "uuid",
            "name": "text",
            "search_query": "text",
            "condition_description": "text",
            "condition_met": "bool",
            "last_known_state": "json",
            "last_notified_at": "ts",
            "created_at": "ts",
            "updated_at": "ts",
            "notification_channels": "text_array",
            "notification_email": "text",
            "webhook_url": "text",
            "webhook_secret": "text",
            "notifications": "json",
            "last_execution_id": "uuid",
            "state": "text",
            "state_changed_at": "ts",
            "is_public": "bool",
            "view_count": "int",
            "subscriber_count": "int",
            "forked_from_task_id": "uuid",
            "next_run": "ts",
            "context": "json",
            "attached_connector_slugs": "text_array",
        },
        deferred=("last_execution_id", "forked_from_task_id"),
    ),
    "task_executions": Table(
        pk="id",
        columns={
            "id": "uuid",
            "task_id": "uuid",
            "status": "text",
            "started_at": "ts",
            "completed_at": "ts",
            "result": "json",
            "error_message": "text",
            "grounding_sources": "json",
            "created_at": "ts",
            "notification": "text",
            "retry_count": "int",
            "error_category": "text",
            "internal_error": "text",
        },
    ),
    "task_templates": Table(
        pk="id",
        columns={
            "id": "uuid",
            "name": "text",
            "description": "text",
            "category": "text",
            "icon": "text",
            "search_query": "text",
            "condition_description": "text",
            "is_active": "bool",
            "created_at": "ts",
            "updated_at": "ts",
        },
    ),
    "api_keys": Table(
        pk="id",
        columns={
            "id": "uuid",
            "user_id": "uuid",
            "key_prefix": "text",
            "key_hash": "text",
            "name": "text",
            "created_at": "ts",
            "last_used_at": "ts",
            "is_active": "bool",
        },
    ),
    "waitlist": Table(
        pk="id",
        columns={
            "id": "uuid",
            "email": "text",
            "created_at": "ts",
            "status": "text",
            "invited_at": "ts",
            "notes": "text",
        },
    ),
    "email_verifications": Table(
        pk="id",
        columns={
            "id": "uuid",
            "user_id": "uuid",
            "email": "text",
            "verification_code": "text",
            "verified": "bool",
            "expires_at": "ts",
            "verified_at": "ts",
            "attempts": "int",
            "created_at": "ts",
        },
    ),
    "notification_sends": Table(
        pk="id",
        columns={
            "id": "uuid",
            "user_id": "uuid",
            "task_id": "uuid",
            "recipient_email": "text",
            "notification_type": "text",
            "created_at": "ts",
            "execution_id": "uuid",
            "status": "text",
            "error_message": "text",
        },
    ),
    "webhook_deliveries": Table(
        pk="id",
        columns={
            "id": "uuid",
            "task_id": "uuid",
            "execution_id": "uuid",
            "webhook_url": "text",
            "payload": "json",
            "signature": "text",
            "http_status": "int",
            "response_body": "text",
            "attempt_number": "int",
            "delivered_at": "ts",
            "failed_at": "ts",
            "error_message": "text",
            "next_retry_at": "ts",
            "created_at": "ts",
            "config_hash": "text",
            "lease_token": "uuid",
            "leased_until": "ts",
        },
    ),
    "reserved_usernames": Table(pk="username", columns={"username": "text"}),
    "user_connectors": Table(
        pk="id",
        columns={
            "id": "uuid",
            "user_id": "uuid",
            "toolkit_slug": "text",
            "connected_account_id": "text",
            "status": "text",
            "status_reason": "text",
            "connected_at": "ts",
            "last_used_at": "ts",
            "created_at": "ts",
            "updated_at": "ts",
        },
    ),
}

# Parents before children. tasks loads with its deferred keys empty, and they
# are filled once task_executions exists.
LOAD_ORDER = (
    "users",
    "tasks",
    "task_executions",
    "task_templates",
    "api_keys",
    "waitlist",
    "email_verifications",
    "notification_sends",
    "webhook_deliveries",
    "reserved_usernames",
    "user_connectors",
)

# Exported and checksummed for the archive, never loaded into D1.
ARCHIVE_ONLY: dict[str, Table] = {
    "memory_hygiene_runs": Table(
        pk="id",
        columns={
            "id": "int",
            "created_at": "ts",
            "mode": "text",
            "roster_size": "int",
            "kept": "int",
            "counts": "json",
            "removed": "json",
            "deleted": "int",
            "applied_at": "ts",
            "consolidations": "json",
            "consolidate_failed": "json",
            "consolidated": "int",
        },
    ),
}

# Derived state, not copied. apscheduler_jobs is exported without its pickled
# job_state so the pre-cutover check can compare its run times with
# tasks.next_run.
NOT_COPIED: dict[str, Table] = {
    "apscheduler_jobs": Table(pk="id", columns={"id": "text", "next_run_time": "float"}),
    "alembic_version": Table(pk="version_num", columns={"version_num": "text"}),
}

ALL_TABLES: dict[str, Table] = {**TABLES, **ARCHIVE_ONLY, **NOT_COPIED}

# Columns that exist in D1 only, added after the move (never copied either
# way): tasks.agent_notes holds the watch's notes from mem0, written at cutover;
# notification_sends.provider_message_id the Email Sending message id;
# users.email_opted_out_at when the user turned watch emails off.
D1_ONLY: dict[str, frozenset[str]] = {
    "users": frozenset({"email_opted_out_at"}),
    "tasks": frozenset({"agent_notes"}),
    "notification_sends": frozenset({"provider_message_id"}),
}

assert set(LOAD_ORDER) == set(TABLES), "LOAD_ORDER must list every copied table"

# Webhook delivery ownership (#407)

- `notifications/webhook_delivery.py` owns the initial send and retries; enqueue
  before POST. `scheduler/webhook_retries.py` uses the existing scheduler leader.
- Register/reconcile its persisted job only under scheduler leadership, before
  resume and on leader ticks. An old pod (even paused, via get_jobs) can delete a
  persisted job referencing a new callable it cannot import. This happened during
  #436 rollout: health stayed green but the retry job disappeared. Reconciliation
  must restore only missing jobs, preserving an existing next_run_time. Verify
  repeated persisted-job advancement after all old pods have been replaced.
- `webhook_deliveries` has no `status`, `retry_count` or `response_code`; use
  `delivered_at`/`failed_at`, `attempt_number` and `http_status`.
- Only rows with `config_hash IS NOT NULL` are managed. Never backfill hashes or
  replay historical rows merely because they have `next_retry_at`.
- One managed row per execution. Payload `id` and `X-Webwhen-Delivery` remain the
  execution ID; no new header. Receiver deduplication is required for ambiguous
  POST outcomes. Four committed claims, not four guaranteed wire sends.
- A claim token fences DB completion, a 60s lease permits recovery, and a 15s total
  config/HTTP deadline bounds normal sends. It cannot revoke an already accepted
  or indefinitely suspended process's remote side effect.
- Resolve current task/user settings; URL/secret/custom-header/source changes or
  webhook removal cancel queued delivery. Hash equality avoids extra credential
  snapshots. A disabled inherited user webhook cancels; pausing a watch does not.
- Migration must precede new code. On application rollback remove persisted
  `retry-webhook-deliveries` APScheduler job before removing its callable; keep
  additive schema. Full downgrade requires stopped workers/drained leases.
- This branch is a local review candidate, not evidence of migration/deployment.
  See `.discovery/webhook-retry-plan.md` for gates and validation limitations.

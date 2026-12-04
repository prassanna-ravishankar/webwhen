# Webhook retries — issue #407

Base: `20b792ba4066547bcc1f18b821f4d0477a45dad9`, branch `codex/webhook-retry-plan`.
Local reversible implementation/tests authorized by Anya on 2026-12-04;
migration execution, live sends, deployment and merge remain gated.

## Evidence and preserved behavior

- `backend/src/webwhen/scheduler/activities.py:261`: first POST precedes INSERT;
  failure stores attempt 1 and next retry, but no consumer runs.
- `backend/src/webwhen/repositories/webhook.py:122`: unused reader filters
  nonexistent `status`; writer also uses nonexistent `retry_count` and
  `response_code`. Actual schema is in
  `backend/alembic/versions/e95666a4cd0e_squashed_initial.py:311`:
  `attempt_number`, `http_status`, `delivered_at`, `failed_at`, `next_retry_at`.
- `backend/src/webwhen/notifications/webhook.py:99`: 60/300/900-second delays;
  2xx succeeds, other HTTP/transport failures retry. Keep this policy, POST,
  payload shape, custom-header protection and HMAC format.
- The existing payload `id` and `X-Webwhen-Delivery` already equal execution ID
  (`notifications/webhook.py:129`). Preserve both across attempts. No new header
  or public identity contract is needed. The DB delivery UUID stays internal.
- `backend/src/webwhen/api/main.py:96`: existing paused-on-followers scheduler
  and advisory-lock leader own recurring jobs. `max_instances=1` alone is not a
  distributed claim; leadership changes can leave an old invocation running.
- `scheduler/job.py:318`: webhook failure is caught as notification failure;
  monitoring execution still succeeds. Preserve that separation and the first
  immediate attempt. The execution's notification_failed flag remains historical
  (first send failed); retry outcome lives in the delivery row.
- Issue #407's zero webhook users is a Nov29 observation, not current evidence.

## Smallest stages and exact files

1. Add migration after `e3b9d1f7a2c4`: nullable `config_hash`, `lease_token`,
   `leased_until`; nullable signature for queued/pre-send rows; unique execution
   index restricted to `config_hash IS NOT NULL`. No legacy row mutation or
   deduplication. Fix `repositories/webhook.py` to use actual columns and provide
   enqueue, atomic claim, fenced completion and expired-final-claim cleanup.
2. Add `notifications/webhook_delivery.py` as the shared first/retry owner;
   `scheduler/activities.py` persists once before sending through it. One row per
   new execution; enqueue conflict returns the original immutable payload/config.
   `notifications/webhook.py` uses aware UTC backoff. Do not rerun the agent/email.
3. Add `scheduler/webhook_retries.py` and register it in `api/main.py`: 30s poll,
   sequential batch of at most 10, claim just before sending. Reuse leader and
   coalescing defaults. No per-delivery scheduler jobs or new queue service.
4. Add focused tests, notification delivery documentation and repo memory.

## Claims, failure and crash semantics

Four total claimed attempts, including the first. Atomically select due managed
rows with `FOR UPDATE SKIP LOCKED`, increment count and assign a fresh token with
60s lease, commit, then POST outside transaction. Hard total send deadline 15s
is below lease; HTTP client's existing per-operation timeout is 10s. Store a
fallback due time at claim using that attempt's delay, so a crashed attempt does
not skip backoff. Ordinary failed completion schedules from completion time.

Only matching token may finalize/clear the lease. Success sets delivered_at and
clears next_retry/error; exhaustion/cancellation sets failed_at and clears
next_retry. Expired fourth claims terminalize without sending a fifth time.
Unexpected exceptions release nothing optimistically: lease recovery handles
them; stop the current sweep on DB failure rather than hot-looping. Cancellation
propagates and HTTP client closes. Claim immediately before each send, never
lease an entire sequential batch ahead of time.

- Crash before enqueue: no event persisted; fixing the execution-to-notification
  transactional gap would be a separate outbox change. Do not claim it solved.
- Crash after enqueue/before claim: poller sends initial attempt.
- Crash after claim/before POST: consumes one claim; bounded budget favors no
  unbounded retries over guaranteeing four actual wire sends.
- Accepted POST then crash/failed completion write: duplicate possible after
  recovery. At-least-once retry semantics, not exactly once or guaranteed arrival.
- Failover/parallel pollers: one current DB claim; stale owner cannot overwrite
  new state. An indefinitely suspended process can still POST after lease expiry;
  fencing cannot revoke a remote side effect. Receiver deduplication remains needed.
- Deleted task/execution: existing cascade removes row; no resurrection.
- Task paused after the event: delivery still represents an already-earned event;
  do not couple it to future monitoring state. Removing webhook channel cancels it.

## Configuration rule and alignment decisions

Never retarget a queued payload. Re-resolve effective URL/secret/custom headers
from current task/user configuration before sending; missing/disabled inherited
configuration or removed webhook channel cancels. Use the original URL only.
One SHA256 of canonical effective URL, secret, headers and task/user source at
enqueue detects changes; mismatch terminalizes with a non-secret reason. Do not
store extra secret/header copies. This is a small equality check, not configuration
versioning. It cannot revoke a send already in flight when settings change.

Without a hash, URL equality alone cannot detect same-URL secret rotation or
custom-auth-header changes, and could send an old event using new credentials.
The hash is therefore recommended for this specific safety boundary. Alternative
requires cancellation in every settings write path (more coupling). Alignment
needed on cancellation rather than retargeting; no automatic legacy replay is
already aligned. Existing unmanaged rows have NULL hash and remain untouched.

## Migration, rollout and rollback

Additive fields/index do not break old readers/writers. New code requires schema
first. Mixed-version old writers create NULL-hash unmanaged records, which must
not be replayed; accept this bounded rollout gap rather than backfill/send.
Unique partial index avoids historical duplicate execution rows and NULL execution
IDs; new enqueue requires an execution ID. No default hash or time-based replay.

Application rollback stops the new worker; keep additive schema in place.
APScheduler persists jobs by import path: remove `retry-webhook-deliveries` from
the job store as an explicit rollback action before removing its callable. Do not
leave an orphaned persisted job firing against old code. Full schema downgrade
requires workers stopped and leases drained; queued NULL signatures must be made
compatible with original NOT NULL (empty string sentinel) without remote sends.
Dropping lease/config columns loses retry ownership metadata, so retain delivery
rows and export/inspect before choosing destructive downgrade. No downgrade is
executed in this task. Schema-only rollback is not safe under running new code.

## Meaningful sandbox verification

- MockTransport only: stable event/header ID and stored payload, new signature
  timestamps, reserved-header protection, 2xx success, non-2xx/timeout backoff,
  fourth-attempt exhaustion, config removal/URL/secret/header change cancellation.
- Enqueue-before-send and duplicate enqueue do not create another logical event;
  first failure retains monitoring execution behavior; no email/agent retry.
- Real isolated PostgreSQL (authorized disposable execution only): two concurrent claimers,
  expired leases, stale-token completion, final crashed claim, unchanged legacy
  rows, duplicate enqueue, partial-index behavior with historical duplicates.
  Mock SQL assertions alone are not proof of these database guarantees.
- Migration source/offline review now; do not execute migrations. Run existing
  webhook tests and required lint with no production keys or network transport.
- Independent review via portfolio owner `repow-1-6ce8fd00` before final gate.

### Local implementation and verification, 2026-12-04

Stages 1–4 implemented locally. Existing header contract preserved. Reviewer
found unsupported docs claims for delivery-history `offset`/`next_retry_at`;
removed them without expanding the API. Config-hash rationale accepted in source
review; inherited-webhook disable semantics documented as a deliberate rule.

`just lint` passed after installing existing agent eval dependencies and frontend
lockfile dependencies (no dependency/lockfile changes). Existing frontend warnings
remain. Final combined webhook/scheduler/leader/job/task-notification/activity
regression run: 104 passed, 9 opt-in PostgreSQL tests skipped in the ordinary
host run (those 9 passed separately in the isolated container).

Anya separately authorized throwaway PostgreSQL tests without Alembic execution.
`backend/tests/test_webhook_retry_postgres.py` ran 9 real SQL tests on PostgreSQL
16.15: concurrent enqueue/claim, SKIP LOCKED, expired-claim recovery and stale-token
fencing, all three crash-fallback backoffs and fourth-claim exhaustion, success
and failure cleanup, legacy duplicate exclusion, and cascade deletion. All passed.
Test schema is minimal and constructed directly; this is SQL proof, not a claim
that upgrade/downgrade has been executed.

Isolation: owned container `webwhen-webhook-retry-407-test`, database
`webhook_retry_sandbox`, tmpfs data, no production mounts/credentials. Dedicated
Docker internal network `webwhen-webhook-retry-407-testnet`; no published service
port. Runner used cached `webwhen-backend-framework-check:latest`, read-only owned
backend source mount and `env -i` with only PATH/PYTHONPATH/test DSN/cache flags.
No outbound network or provider/live HTTP. Test schemas were dropped per test;
runner auto-removed, database container and owned network explicitly removed.
Post-cleanup container/network listings for this test prefix were empty.

## Continuity and GSC reconciliation

Read-only schedule listing confirms successor wakeups `sched-a5035e7c` (Dec6
05:30Z) and `sched-8d3dd9a0` (Dec9 11:30Z). Existing Dec6 05:00Z passing-watch
consolidation remains unchanged. #419/#430 and research-context stay parked;
Novu credential steps remain Prass-gated.

Legacy `sched-c3783809` runs daily 09:00Z to alias `torale-codex`, with text asking
for sitemap/VisualPing inspection following the May22 sitemap resubmission.
Current catch-up note keeps GSC sign-in as a laptop item; no fresh GSC result was
obtained. Recommend Anya retire this stale daily cron, preserving the parked GSC
follow-up in the catch-up note and replacing it only when access/next action is
explicitly resumed. Do not infer indexing is healthy or completed. Schedule was
read only; no sign-in, submission, indexing request or schedule edit performed by
this owner. Anya subsequently confirmed she retired the stale GSC cron; Dec6/9
successor wakeups remain.

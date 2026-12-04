# Retry-job rollout repair

Production #436 merged145043a1 from exact-reviewed447988d, tree identical.
Production workflow47322503713 succeeded, actual migrationa9c4e2d817b6 applied,
all deployments healthy on145043a1. Initial registration was observed, then job
disappeared while scheduler heartbeat kept advancing. GCP logs confirmed:

```
ModuleNotFoundError: No module named 'webwhen.scheduler.webhook_retries'
Unable to restore job "retry-webhook-deliveries" -- removing it
```

Old20b792ba scheduler leadership overlapped new API startup; the new paused
follower wrote an import path the old scheduler did not know. APScheduler removes
unrestorable persisted jobs. Paused old followers can also do this on get_jobs.
Health alone was not feature proof. Live read-only baseline/post checks showed
zero webhook deliveries and zero active webhook-channel watches. No sends made.

## Small correction

API passes an optional ensure_jobs callback to existing SchedulerLeader. Only the
advisory-lock holder calls it: after acquiring the lock before resume, and after
successful connection checks on active leader ticks. ensure_webhook_retry_job
adds only an absent job; it never replaces/postpones an existing job. Failure on
acquisition closes the new lock connection without resume; active callback failure
uses existing pause/release/retry loop. No migration, user setting, new flag,
manual job-store edit or live repair script.

Late old readers can still remove the row transiently during mixed-version overlap;
the next successful leader tick heals it. Stable persisted advancement must be
observed after all old pods have gone, over multiple actual 30s intervals.

## Validation and release gate

Unit coverage includes follower never-registers, lock-before-register-before-resume,
initial failure/cancellation releases lock, active failure pauses before release
and can reacquire, and existing next_run preservation/missing-row recreation.

Disposable PostgreSQL mixed-version harness uses actual old20b792ba source and
the new source with a real SQLAlchemy job store/advisory locks. It reproduces old
paused restoration deleting the row, new follower suppression while old leader
holds lock, takeover registration, late old-reader removal plus tick healing, and
normal next_run preservation. It waits for two actual serialized 30s worker sweeps
whose repository SQL completes, with an empty migrated sandbox and HTTP forbidden.
No production credentials/network and no remote HTTP. Harness/log retained as
local review evidence under /tmp/webwhen-webhook-migration.53G0OK/verify_mixed_leader.py
and mixed-leader.log. Final outcome is recorded in the PR/review handoff.

Correction must pass independent exact-source review and green CI before the
already-authorized production deploy. No new migration is needed. After rollout,
verify job survives/advances repeatedly, source/image identity, migration remains
a9, scheduler/public health and recent errors. Zero webhook traffic means no live
delivery behavior claim. Existing retain-schema/hook-bypassing rollback applies.

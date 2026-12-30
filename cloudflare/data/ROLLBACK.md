# Webwhen rollback after Cloudflare takes traffic

Keep the original Postgres freeze export, the same database frozen and the GKE API
at zero replicas throughout recovery. Use a fresh private directory for each
attempt. Exports and SQL contain user data. Obtain approval for production route
changes and for applying the reverse transaction.

1. **Fence all requests.** Put maintenance responses in front of every Worker
   ingress, including the web frontend, API, service callers and alternate routes.
   Verify reads and writes cannot reach the application. Even a public task GET
   can update its view count. Keep the fence in place through verification.
2. **Pause and drain.** Run `cutover.py pause --yes` with the intended D1 target,
   then `cutover.py paused` on that target. The switch blocks new watch turns.
   Wait for outstanding requests, deferred writes, running turns and delivery
   workflows (including queued retries) to finish. Confirm no seed is pending.
   If a pending manual execution needs a wake to finish, keep ingress fenced,
   resolve it under supervision, then pause and check again.
3. **Check both snapshots.** Run `migrate.py readback CURRENT.jsonl` with the
   same target. It compares two passes. Export Postgres again and run
   `migrate.py compare FREEZE.jsonl.gz PG-NOW.jsonl.gz`. Stop on any difference.
   Run `migrate.py reverse FREEZE.jsonl.gz CURRENT.jsonl rollback.sql`. It
   rejects pending or running executions and open managed webhooks. A failure
   requires a fresh readback after drainage. Never reuse an earlier SQL file.
4. **Restore.** Apply the reviewed transaction once as the table owner with
   `psql -X -v ON_ERROR_STOP=1 -f rollback.sql`. Export Postgres again and run
   `migrate.py compare CURRENT.jsonl PG-AFTER.jsonl.gz`. Require equal counts
   and checksums for every copied table. D1-only agent notes and provider message
   IDs stay in D1. **So do email opt-outs** (`users.email_opted_out_at`), which the
   Python API does not know. Before step 5, for each opted-out user, set
   `notification_channels` to `{webhook}` on tasks that already list `webhook`,
   and on email-only tasks if the user has no default webhook (their runs then
   show a failed delivery; nothing is sent). Pause their other email-only tasks:
   `{webhook}` would start posting to that default webhook. Null or empty
   channels mean email, so treat those tasks as email-only.
   While Python serves, their new watches email again and unsubscribe links in
   sent emails fail. Rolling back only the Worker, to a version without
   opt-outs, also emails these users again.
5. **Resume one scheduler.** Leave Cloudflare paused. Restore the GKE routes
   under the fence and scale the GKE API to one replica. Reverse SQL removes
   obsolete watch jobs in the transaction so startup sync recreates them from
   restored task schedules. Verify scheduler leadership, zero active job
   mismatches with `migrate.py check` on a fresh export, and no runnable jobs
   for paused, deleted or completed watches. Check health and the first due
   execution for duplicate deliveries before declaring recovery complete.
   Lift the ingress fence only after the routing, health and scheduler checks pass.

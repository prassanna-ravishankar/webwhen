# Memory Index

- [project_webhook_retries.md](project_webhook_retries.md) - Durable webhook retry ownership, legacy exclusion, idempotency and rollback gates (#407)

- [feedback_landing_copy.md](feedback_landing_copy.md) - Landing copy: plain words, no "watch" noun, fresh and current examples (no PS5), only verified claims
- [project_infra_gotchas.md](project_infra_gotchas.md) - GKE Autopilot spot preemptions, cloud-sql-proxy auth delays, agent cold-start probe failures
- [project_gemini_503s.md](project_gemini_503s.md) - Gemini 503s classified as "unknown" not "rate_limit" in errors.py; 19% failure rate, open issue
- [project_execution_id_reuse_legacy.md](project_execution_id_reuse_legacy.md) - Pre-PR#207 rows have inflated durations and stale errors; don't backfill, they age out
- [project_notification_links.md](project_notification_links.md) - Notification CTAs are owner links; public `/tasks/:id` returns 404 for private watches
- [project_watch_lifecycle.md](project_watch_lifecycle.md) - Watches are user-controlled; suppress agent auto-completion and guard rescheduling races
- [project_auth_deeplink_race.md](project_auth_deeplink_race.md) - Owner deep links must wait for backend auth readiness before fetching private watches
- [project_compatibility_retirement.md](project_compatibility_retirement.md) - Torale SDK/env/config shims retired Nov 2026 (#364); infra names left alone
- [project_search_retrieval.md](project_search_retrieval.md) - Search is independent from the reasoning model; Perplexity/Parallel replaced Gemini native grounding based on evals
- [project_lb_rollout_503.md](project_lb_rollout_503.md) - Gateway 503s on rollout/keep-alive: drain trio + keep-alive > 600s (#381); api open (#382)
- [project_legacy_retirement.md](project_legacy_retirement.md) - Retiring GKE, Novu, Resend and Postgres: rollback window to 2027-01-03, order, and the gateway-redirect trap

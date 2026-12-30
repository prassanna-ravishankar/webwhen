# Webwhen maintenance fence

Run `node --test index.test.mjs` and `../webwhen/node_modules/.bin/wrangler deploy --dry-run` here.
The Worker has no public preview, origin fetch, data bindings or bypass. Publish the
script privately before changing routes. Use private bindings for candidate probes.

In Clusterkit, keep the keys and targets of `local.webwhen_production_routes`
and the existing `cloudflare_workers_route.webwhen_production` resource addresses.
Use a persistent Terraform selection for its script, for example
`script = var.webwhen_maintenance ? "webwhen-fence" : each.value`.
Keep the selection consistent across applies. Check the actual route diff every time.

1. Select the fence on all five patterns. Expect five additions at first cutover
   or five in-place changes when production routes already exist. Keep staging,
   docs, www and legacy redirects as they are.
2. Verify 503, Retry-After and no-store on the API, apex, robots, XML and static
   JSON routes. Confirm the old origin cannot accept direct writes and drain
   outstanding work before freezing. Routes propagate independently.
3. After the private candidate passes data, seed and health checks, switch the
   same five scripts in place. The API wildcard, robots, XML and JSON go to
   `webwhen`. The apex wildcard goes to `webwhen-web`. Verify every route and
   repeat the plan for zero drift. Treat any partial opening as possible writes.
4. For rollback, select the fence again, verify all five responses, then pause
   and drain according to [the rollback runbook](../data/ROLLBACK.md). Keep
   the fence in place until the restored origin is ready to serve.

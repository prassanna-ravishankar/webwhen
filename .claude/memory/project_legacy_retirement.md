---
name: legacy-retirement
description: What still has to happen before the old GKE stack, Novu, Resend and Postgres can be deleted, and the traps found
type: project
---

# Legacy retirement

Production moved to Cloudflare on 2026-12-20. GKE stays at zero replicas as the
rollback path until 2027-01-03; delete nothing it needs before then.

**Done 2026-12-30:**
- Changelog and eval cases moved out of `backend/` and `torale-agent/` (#502).
- Python SDK docs retired (#503). `webwhen` was never published to PyPI.
- Frontend build values live in `frontend/cf-env/` (#506); the GKE deploy
  workflows are removed.
- clusterkit #71 applied: the `torale.ai`, `api.torale.ai`, `docs.torale.ai` and
  `www.webwhen.ai` redirects run on Cloudflare.
- Both databases are dumped and restore-tested, on Prass's Mac in
  `~/.local/state/webwhen-archive-20261230/`.

**Still open:** email opt-out (#504) is on staging only. Production needs its own
`UNSUBSCRIBE_SECRET` and migration 0006 before any API deploy from main.

**Traps:**
- `frontend-pr.yml` still lints `helm/`. Delete that job and its path filters
  together with the chart, `helmfile.yaml.gotmpl` and the `justfile` helmfile
  recipe.
- Cloudflare redirects only run on proxied DNS records. Keep the records for those
  four hosts when cleaning up ExternalDNS, and repoint the `torale.ai` apex
  before the gateway's static IP is released.
- `clusterkit-db` and the cluster are shared (Bananagraph and others). Drop only
  the `torale` and `torale_staging` databases and releases.
- Novu sent through Resend (`send.webwhen.ai`). `webwhen.ai` was Resend's only
  domain and its last send was 2026-12-20, so close Novu first, then Resend.

**Order after 2027-01-03:** Helm releases, legacy code, Novu,
Resend and its DNS, unused keys, then the two databases.

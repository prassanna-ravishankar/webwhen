---
name: legacy-retirement
description: What still has to happen before the old GKE stack, Novu, Resend and Postgres can be deleted, and the traps found
type: project
---

# Legacy retirement

Production moved to Cloudflare on 2026-12-20. GKE stays at zero replicas as the
rollback path until 2027-01-03; delete nothing it needs before then.

**Opened as PRs on 2026-12-30** (check that each has merged and deployed):
- #502 moves the changelog and eval cases out of `backend/` and `torale-agent/`.
- #503 retires the Python SDK docs. `webwhen` was never published to PyPI.
- #504 adds email opt-out to the Worker.
- clusterkit #71 moves the `torale.ai`, `api.torale.ai`, `docs.torale.ai` and
  `www.webwhen.ai` redirects to Cloudflare.
- Both databases are dumped and restore-tested, on Prass's Mac in
  `~/.local/state/webwhen-archive-20261230/`.

**Traps:**
- `frontend/scripts/cf-build.sh` reads `NEXT_PUBLIC_*` values from
  `production.yml` and `staging.yml`, and `check-public-env-parity.sh` compares
  them with the Helm values. Move the values and update the check before deleting
  those workflows or `helm/`, or frontend builds fail.
- Cloudflare redirects only run on proxied DNS records. Keep the records for those
  four hosts when cleaning up ExternalDNS, and repoint the `torale.ai` apex
  before the gateway's static IP is released.
- Those four redirects are HTTPRoute filters on the GKE gateway, so they work
  with no pods. Uninstalling the Helm release before clusterkit #71 is applied
  breaks them.
- `clusterkit-db` and the cluster are shared (Bananagraph and others). Drop only
  the `torale` and `torale_staging` databases and releases.
- Novu sent through Resend (`send.webwhen.ai`). `webwhen.ai` was Resend's only
  domain and its last send was 2026-12-20, so close Novu first, then Resend.

**Order after 2027-01-03:** Helm releases, legacy code and workflows, Novu,
Resend and its DNS, unused keys, then the two databases.

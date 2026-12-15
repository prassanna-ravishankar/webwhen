---
name: infra-gotchas
description: GKE Autopilot spot instance behavior and cold-start timing issues
type: project
---

Cluster runs GKE Autopilot with spot instances (`cloud.google.com/gke-spot=true`). Nodes get preempted regularly by GCP -- this is by design, not OOM. When a spot node is reclaimed, all pods get evicted and rescheduled to new nodes.

**Why this matters:** During a spot preemption on 2026-04-06, cloud-sql-proxy failed to authenticate on the new node (`failed to create default credentials`) because workload identity tokens take a moment to propagate after node creation. The agent pods also failed startup probes (30 failures x 5s = 2.5min limit) because cold starts are slow on fresh spot nodes. Both resolved on their own after ~3 minutes.

**How to apply:** When debugging pod failures, check `kubectl describe node` for spot labels before assuming OOM. Transient cloud-sql-proxy auth failures after node rotation are expected and self-healing. If agent startup probes become a recurring issue, consider increasing the failure threshold.

**Node upgrades (2026-12-15):** A GKE node auto-upgrade from v1.35 to v1.36 drained the single node holding every torale pod. api and web returned 503 from 15:37:31Z to 15:40:10Z, and no scheduled run was missed. The decision is to accept this until the Cloudflare move: no PDB and no second replica, the same call Prass made for the relay. A PDB with 1 replica only delays the drain, and a second replica is a billing change. Only a maintenance window was proposed, through clusterkit. No window was set on the cluster before that.

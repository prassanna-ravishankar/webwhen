// Every route the API serves, in the FastAPI app's registration order. The
// table drives the router and the route contract (cloudflare/contract/).
import { type HealthStatus, healthStatus } from "../watch/health";
import { contract, type Route } from "./http";
import type { ApiCtx } from "./ctx";
import { connectorRoutes } from "./connectors";
import { publicTaskRoutes, rssRoutes, statsRoutes, templateRoutes, waitlistRoutes } from "./public";
import { seoRoutes, staticRoutes } from "./seo";
import { taskRoutes } from "./tasks";
import { userRoutes } from "./users";
import { notificationRoutes, verificationRoutes } from "./verification";
import { webhookRoutes } from "./webhooks";

const healthRoute: Route<ApiCtx> = {
  method: "GET",
  path: "/health",
  auth: "none",
  status: 200,
  raises: [],
  // The health cron's latest report. 503 when D1 cannot be read or the report
  // is stale (the cron has stopped); findings are 200 with status "degraded".
  handle: async (c) => {
    let body: HealthStatus | { status: "unavailable" };
    try {
      body = await healthStatus(c.db, c.now());
    } catch {
      body = { status: "unavailable" };
    }
    const ok = body.status === "healthy" || body.status === "degraded";
    return new Response(JSON.stringify(body), { status: ok ? 200 : 503, headers: { "content-type": "application/json" } });
  },
};

export const routes: Route<ApiCtx>[] = [
  ...userRoutes,
  ...waitlistRoutes,
  ...seoRoutes,
  ...rssRoutes,
  ...taskRoutes,
  ...templateRoutes,
  ...verificationRoutes,
  ...webhookRoutes,
  ...notificationRoutes,
  ...connectorRoutes,
  ...publicTaskRoutes,
  healthRoute,
  ...statsRoutes,
  ...staticRoutes,
];

// The route contract, in extract.py's form, for cloudflare/contract/diff.py.
export const routeContract = () => contract(routes);

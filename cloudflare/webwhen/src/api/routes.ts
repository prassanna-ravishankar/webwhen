// Every route the API serves, in the FastAPI app's registration order. The
// table drives the router and the route contract (cloudflare/contract/).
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
  // No scheduler leader on Workers: every watch arms its own wakes.
  handle: async () => ({ status: "healthy", scheduler_leader: true }),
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

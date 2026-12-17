// Every route the API serves, in the FastAPI app's registration order. The
// table drives the router and the route contract (cloudflare/contract/).
import { contract, type Route } from "./http";
import { type TaskCtx, taskRoutes } from "./tasks";

const healthRoute: Route<TaskCtx> = {
  method: "GET",
  path: "/health",
  auth: "none",
  status: 200,
  raises: [],
  // No scheduler leader on Workers: every watch arms its own wakes.
  handle: async () => ({ status: "healthy", scheduler_leader: true }),
};

export const routes: Route<TaskCtx>[] = [healthRoute, ...taskRoutes];

// The route contract, in extract.py's form, for cloudflare/contract/diff.py.
export const routeContract = () => contract(routes);

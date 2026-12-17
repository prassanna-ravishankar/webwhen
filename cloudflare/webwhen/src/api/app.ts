// The API Worker's request handler: the route table, rate limits, auth and
// errors, in the FastAPI app's order (api/main.py). Rate limits run first, as
// slowapi's middleware does; auth runs before a route validates its input, as
// FastAPI resolves the auth dependency first.
import { getAgentByName } from "agents";

import type { WatchAgent } from "../watch/agent";
import { authenticate, type AuthEnv } from "./auth";
import { corsOrigins, errorResponse, HttpError, json, router, withMiddleware } from "./http";
import { routes } from "./routes";
import type { Schedule, TaskCtx } from "./tasks";

export interface ApiEnv extends AuthEnv {
  WATCH: DurableObjectNamespace<WatchAgent>;
  FRONTEND_URL?: string;
  MAX_ACTIVE_TASKS_PER_USER?: string;
  // Rate Limiting bindings, one per limit (RL_10: 10 per 1 minute).
  RL_10?: RateLimit;
}

export interface ApiDeps {
  schedule?: Schedule;
  now?: () => number;
}

const api = router(routes);

function watchSchedule(env: ApiEnv): Schedule {
  return {
    seed: async (taskId, nextRun) => {
      await (await getAgentByName(env.WATCH, taskId)).seed(taskId, nextRun);
    },
    stop: async (taskId) => {
      await (await getAgentByName(env.WATCH, taskId)).stop();
    },
  };
}

// get_user_or_ip: a bearer token's hash, else the client address.
async function rateKey(req: Request, kind: "user_or_ip" | "ip"): Promise<string> {
  const auth = req.headers.get("authorization") ?? "";
  if (kind === "user_or_ip" && auth.startsWith("Bearer ")) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(auth.slice(7))));
    return `user:${[...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  return req.headers.get("cf-connecting-ip") ?? "unknown";
}

export async function handleApi(req: Request, env: ApiEnv, ctx: ExecutionContext, deps: ApiDeps = {}): Promise<Response> {
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? watchSchedule(env);
  return withMiddleware(req, corsOrigins(env.FRONTEND_URL || "https://webwhen.ai"), () =>
    api.dispatch(req, async (route, params) => {
      try {
        if (route.rateLimit) {
          const limiter = (env as unknown as Record<string, RateLimit | undefined>)[route.rateLimit.binding];
          const key = `${route.method} ${route.path} ${await rateKey(req, route.rateLimit.key)}`;
          if (limiter && !(await limiter.limit({ key })).success) {
            return json({ error: `Rate limit exceeded: ${route.rateLimit.limit}` }, 429);
          }
        }
        const user = route.auth === "none" ? null : await authenticate(req, env, now);
        const c: TaskCtx = {
          req,
          db: env.DB,
          user,
          schedule,
          maxActiveTasks: Number(env.MAX_ACTIVE_TASKS_PER_USER ?? 50),
          now,
          waitUntil: (p) => ctx.waitUntil(p),
        };
        const body = await route.handle(c, params);
        return route.status === 204 ? new Response(null, { status: 204 }) : json(body, route.status);
      } catch (e) {
        if (e instanceof HttpError) return errorResponse(e);
        console.error(JSON.stringify({ event: "api_unhandled", route: `${route.method} ${route.path}`, error: String(e).slice(0, 500) }));
        return new Response("Internal Server Error", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
    }),
  );
}

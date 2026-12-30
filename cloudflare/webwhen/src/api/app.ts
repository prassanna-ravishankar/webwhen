// The API Worker's request handler: the route table, auth, rate limits and
// errors, in the FastAPI app's order (api/main.py): auth first, as FastAPI
// resolves the auth dependency first, then the route validates its input,
// then its rate limit applies, as slowapi's route decorator does.
import { Composio } from "../connectors/composio";
import { createClerkClient } from "@clerk/backend";
import { getAgentByName } from "agents";

import { type Mailer, NOTIFY_FROM, renderVerification, sendEmail } from "../deliver/email";
import { mailConfig } from "../deliver/workflow";
import type { WatchAgent } from "../watch/agent";
import { authenticate, type AuthEnv } from "./auth";
import { corsOrigins, errorResponse, HttpError, json, router, withMiddleware } from "./http";
import { routes } from "./routes";
import type { ApiCtx, ClerkProfile, Schedule } from "./ctx";

export interface ApiEnv extends AuthEnv {
  WATCH: DurableObjectNamespace<WatchAgent>;
  FRONTEND_URL?: string;
  MAX_ACTIVE_TASKS_PER_USER?: string;
  MAX_USERS?: string;
  // Rate Limiting bindings, one per limit (RL_10: 10 per 1 minute).
  RL_10?: RateLimit;
  RL_3?: RateLimit;
  RL_5?: RateLimit;
  RL_20?: RateLimit;
  API_URL?: string;
  COMPOSIO_API_KEY?: string;
  EMAIL?: Mailer;
  EMAIL_TO_RECIPIENTS?: string;
  // "1" on staging: every response carries X-Robots-Tag: noindex, nofollow (as GKE staging sent).
  NOINDEX?: string;
  ALERT_TO?: string;
  UNSUBSCRIBE_SECRET?: string;
}

export interface ApiDeps {
  schedule?: Schedule;
  clerkProfile?: ApiCtx["clerkProfile"];
  now?: () => number;
  sendVerificationEmail?: ApiCtx["sendVerificationEmail"];
  fetch?: ApiCtx["fetch"];
  // Retry waits (Composio), so tests need not sleep.
  sleep?: (ms: number) => Promise<void>;
  composioBaseUrl?: string;
}

// novu_service.send_verification_email, through Email Sending. Without the
// EMAIL binding nothing is sent (Python logs the code instead; a code is a
// secret, so it is not logged here). Failures are logged and swallowed, as
// Python ignores them.
function verificationEmails(env: ApiEnv): ApiCtx["sendVerificationEmail"] {
  const mail = mailConfig(env, NOTIFY_FROM);
  return async (m) => {
    try {
      const r = await sendEmail(mail, m.email, renderVerification({ code: m.code, user_name: m.userName, expires_in_minutes: m.expiresInMinutes }));
      if (r.status === "failed") console.warn(`verification email not sent: ${r.error}`);
    } catch (e) {
      console.warn(`verification email not sent: ${(e as Error).message}`);
    }
  };
}

// Clerk's users.get: the primary email and first name. Only sync-user reads
// it. Without CLERK_SECRET_KEY a session caller is refused in authenticate();
// an API-key caller gets here and the 503 below, as in Python. A failure's text
// is @clerk/backend's, not the Python SDK's.
function clerkProfiles(env: ApiEnv): ApiCtx["clerkProfile"] {
  return async (clerkUserId) => {
    if (!env.CLERK_SECRET_KEY) throw new HttpError(503, "Clerk client not initialized");
    const u = await createClerkClient({ secretKey: env.CLERK_SECRET_KEY }).users.getUser(clerkUserId);
    const primary = u.emailAddresses.find((e) => e.id === u.primaryEmailAddressId);
    return { email: primary?.emailAddress ?? null, firstName: u.firstName } satisfies ClerkProfile;
  };
}

const api = router(routes);

function watchSchedule(env: ApiEnv): Schedule {
  return {
    seed: async (taskId, nextRun) => {
      return (await getAgentByName(env.WATCH, taskId)).seed(taskId, nextRun);
    },
    stop: async (taskId, keepManualRun) => {
      await (await getAgentByName(env.WATCH, taskId)).stop(keepManualRun);
    },
    runNow: async (taskId, force) => {
      const r = await (await getAgentByName(env.WATCH, taskId)).runNow(taskId, force);
      return "busy" in r ? null : r;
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
  const res = await serve(req, env, ctx, deps);
  if (env.NOINDEX !== "1") return res;
  // Staging: nothing it serves is to be indexed.
  const out = new Response(res.body, res);
  out.headers.set("X-Robots-Tag", "noindex, nofollow");
  return out;
}

async function serve(req: Request, env: ApiEnv, ctx: ExecutionContext, deps: ApiDeps): Promise<Response> {
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? watchSchedule(env);
  const clerkProfile = deps.clerkProfile ?? clerkProfiles(env);
  const sendVerificationEmail = deps.sendVerificationEmail ?? verificationEmails(env);
  return withMiddleware(req, corsOrigins(env.FRONTEND_URL || "https://webwhen.ai"), () =>
    api.dispatch(req, async (route, params) => {
      try {
        const user = route.auth === "none" ? null : await authenticate(req, env, now);
        // Admin roles come with the admin routes; until then, refuse (after
        // auth, as require_admin authenticates first).
        if (route.auth === "admin") throw new HttpError(403, "Admin access required");
        let limited = !route.rateLimit;
        const c: ApiCtx = {
          req,
          db: env.DB,
          user,
          schedule,
          clerkProfile,
          maxActiveTasks: Number(env.MAX_ACTIVE_TASKS_PER_USER ?? 50),
          maxUsers: Number(env.MAX_USERS ?? 100),
          frontendUrl: env.FRONTEND_URL || "https://webwhen.ai",
          now,
          waitUntil: (p) => ctx.waitUntil(p),
          sendVerificationEmail,
          fetch: deps.fetch ?? ((i, init) => fetch(i, init)),
          composio: new Composio({ apiKey: env.COMPOSIO_API_KEY || null, baseUrl: deps.composioBaseUrl, fetch: deps.fetch ?? ((i, init) => fetch(i, init)), sleep: deps.sleep }),
          unsubscribeSecret: env.UNSUBSCRIBE_SECRET,
          apiUrl: env.API_URL || "http://localhost:8000",
          rateLimit: async () => {
            limited = true;
            const rl = route.rateLimit;
            if (!rl) return;
            const limiter = (env as unknown as Record<string, RateLimit | undefined>)[rl.binding];
            const key = `${route.method} ${route.path} ${await rateKey(req, rl.key)}`;
            if (limiter && !(await limiter.limit({ key })).success) {
              const error = `Rate limit exceeded: ${rl.limit}`;
              throw new HttpError(429, error, { error });
            }
          },
        };
        const body = await route.handle(c, params);
        if (!limited) throw new Error(`${route.method} ${route.path} has a rate limit its handler never applied`);
        if (body instanceof Response) return body;
        return route.status === 204 ? new Response(null, { status: 204 }) : json(body, route.status);
      } catch (e) {
        if (e instanceof HttpError) return errorResponse(e);
        console.error(JSON.stringify({ event: "api_unhandled", route: `${route.method} ${route.path}`, error: String(e).slice(0, 500) }));
        return new Response("Internal Server Error", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
    }),
  );
}

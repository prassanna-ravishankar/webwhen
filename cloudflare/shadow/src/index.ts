import { Container, ContainerProxy, getContainer } from "@cloudflare/containers";

import { AGENT_HOST, DENIED_HOSTS, decide, type Source } from "./policy";

export { ContainerProxy };

interface Env {
  SHADOW_API: DurableObjectNamespace<ShadowApi>;
  SHADOW_AGENT: DurableObjectNamespace<ShadowAgent>;
  // Secrets (wrangler secret put, from 1Password via deploy.py)
  DATABASE_URL: string;
  GCP_SA_KEY: string;
  GEMINI_API_KEY: string;
  GEMINI_FALLBACK_API_KEY: string;
  PERPLEXITY_API_KEY: string;
  PARALLEL_API_KEY: string;
  TWITTERIO_API_KEY: string;
  MEM0_API_KEY: string;
}

const API_INSTANCE = "api";
const AGENT_INSTANCE = "agent";

async function egress(source: Source, request: Request, env: Env): Promise<Response> {
  const decision = decide(source, request.method, request.url);
  if (decision.action === "agent") {
    return getContainer(env.SHADOW_AGENT, AGENT_INSTANCE).fetch(request);
  }
  if (decision.action === "forward") return fetch(request);
  const { hostname, pathname } = new URL(request.url);
  console.error(
    `SHADOW_EGRESS_BLOCKED source=${source} method=${request.method} host=${hostname} ` +
      `path=${pathname} reason=${decision.reason}`,
  );
  return new Response("Blocked by the webwhen shadow egress policy", { status: 403 });
}

/** API + APScheduler against torale_shadow. Never contacts users. */
export class ShadowApi extends Container<Env> {
  defaultPort = 8000;
  sleepAfter = "15m"; // the cron pings every minute, so this only matters if the cron stops
  // Raw TCP to Cloud SQL (proxy, port 3307) needs internet; HTTP(S) still goes through egress().
  enableInternet = true;
  interceptHttps = true;
  deniedHosts = DENIED_HOSTS;

  static outbound = (request: Request, env: Env) => egress("api", request, env);

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = {
      WEBWHEN_SHADOW: "true",
      DB_POOL_MAX: "3",
      DATABASE_URL: env.DATABASE_URL,
      GCP_SA_KEY: env.GCP_SA_KEY,
      CLOUDSQL_INSTANCE: "baldmaninc:us-central1:clusterkit-db",
      AGENT_URL: `http://${AGENT_HOST}`,
      MEMORY_HYGIENE: "off",
      MEMORY_CONSOLIDATION: "off",
      POSTHOG_ENABLED: "false",
      FRONTEND_URL: "https://webwhen.ai",
      API_URL: "https://shadow.invalid",
      MAX_USERS: "100",
    };
  }
}

/** Monitoring agent. Reads the web and shared memory; never writes memory. */
export class ShadowAgent extends Container<Env> {
  defaultPort = 8000;
  sleepAfter = "15m";
  enableInternet = false; // only HTTP(S), and only through egress()
  interceptHttps = true;
  deniedHosts = DENIED_HOSTS;

  static outbound = (request: Request, env: Env) => egress("agent", request, env);

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = {
      WEBWHEN_SHADOW: "true",
      AGENT_URL: `http://${AGENT_HOST}`,
      GEMINI_API_KEY: env.GEMINI_API_KEY,
      GEMINI_FALLBACK_API_KEY: env.GEMINI_FALLBACK_API_KEY,
      PERPLEXITY_API_KEY: env.PERPLEXITY_API_KEY,
      PARALLEL_API_KEY: env.PARALLEL_API_KEY,
      TWITTERIO_API_KEY: env.TWITTERIO_API_KEY,
      MEM0_API_KEY: env.MEM0_API_KEY,
      MEM0_TELEMETRY: "false",
      MODEL_THINKING_LEVEL: "minimal",
      SHARED_MEMORY_RECALL: "true",
    };
  }
}

export default {
  // No routes and no workers.dev URL: nothing outside Cloudflare can reach the shadow.
  async fetch(): Promise<Response> {
    return new Response("Not found", { status: 404 });
  },

  // Liveness only: starts the API container if it is down, and logs its scheduler state.
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const response = await getContainer(env.SHADOW_API, API_INSTANCE).fetch(
      new Request("http://api.shadow/health"),
    );
    const body = await response.text();
    const line = `SHADOW_HEALTH status=${response.status} body=${body.slice(0, 300)}`;
    if (response.ok) console.log(line);
    else console.error(line);
  },
};

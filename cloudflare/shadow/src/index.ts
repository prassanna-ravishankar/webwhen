import { Container, ContainerProxy, getContainer } from "@cloudflare/containers";

import { agentEnv, apiEnv, type Secrets } from "./env";
import { AGENT_HOST, DENIED_HOSTS, decide, type Source } from "./policy";

export { ContainerProxy };

interface Env extends Secrets {
  SHADOW_API: DurableObjectNamespace<ShadowApi>;
  SHADOW_AGENT: DurableObjectNamespace<ShadowAgent>;
}

const API_INSTANCE = "api";
const AGENT_INSTANCE = "agent";

async function egress(source: Source, request: Request, env: Env): Promise<Response> {
  const decision = decide(source, request.method, request.url);
  if (decision.action === "agent") {
    return getContainer(env.SHADOW_AGENT, AGENT_INSTANCE).fetch(request);
  }
  // Hand redirects back to the container, so its next request passes decide() too.
  if (decision.action === "forward") return fetch(request, { redirect: "manual" });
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
  // Raw TCP to Cloud SQL (proxy, port 3307) needs internet. Only ports 80/443 pass through
  // egress(); any other port leaves unfiltered. What keeps this container from reaching
  // users is the scrub (gated by verify.sql before deploy) and WEBWHEN_SHADOW in the
  // backend, not this policy. The agent, which follows model output, has no such opening.
  enableInternet = true;
  interceptHttps = true;
  deniedHosts = DENIED_HOSTS;

  static outbound = (request: Request, env: Env) => egress("api", request, env);

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = apiEnv(env);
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
    this.envVars = agentEnv(env);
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

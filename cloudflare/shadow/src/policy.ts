// Egress policy for the webwhen shadow. Every HTTP(S) request a shadow container
// makes passes through decide(); anything not explicitly allowed is refused and
// logged as SHADOW_EGRESS_BLOCKED. Users, receivers and shared state are never
// reachable from here (see projects/torale/torale-cloudflare-shadow-plan in the vault).

export type Source = "api" | "agent";

export type Decision =
  | { action: "agent" }
  | { action: "forward" }
  | { action: "deny"; reason: string };

/** Virtual host the API uses to reach the agent container. */
export const AGENT_HOST = "agent.shadow";

/** Never reachable, whatever the method or container. */
export const DENIED_HOSTS = [
  "*.novu.co",
  "*.posthog.com",
  "*.composio.dev",
  "*.clerk.com",
  "*.clerk.accounts.dev",
];

/** Cloud SQL Auth Proxy control plane: the API's only outside HTTPS. */
const API_HOSTS = new Set(["sqladmin.googleapis.com", "oauth2.googleapis.com"]);

/** Model and search APIs the agent may POST to. */
const AGENT_POST_HOSTS = new Set([
  "generativelanguage.googleapis.com",
  "api.perplexity.ai",
  "api.parallel.ai",
  "api.twitterapi.io",
]);

const MEM0_HOST = "api.mem0.ai";
/** mem0 reads only: search. Adds, updates and deletes would change production memory. */
const MEM0_READ_POSTS = new Set(["/v3/memories/search/"]);

const READ_METHODS = new Set(["GET", "HEAD"]);

function matchesGlob(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    return host.endsWith(suffix) || host === pattern.slice(2);
  }
  return host === pattern;
}

export function decide(source: Source, method: string, rawUrl: string): Decision {
  const url = new URL(rawUrl);
  const host = url.hostname.toLowerCase();
  const verb = method.toUpperCase();

  if (DENIED_HOSTS.some((pattern) => matchesGlob(host, pattern))) {
    return { action: "deny", reason: "denied host" };
  }

  if (source === "api") {
    if (host === AGENT_HOST) return { action: "agent" };
    if (API_HOSTS.has(host) && url.protocol === "https:") return { action: "forward" };
    // Webhooks, email and analytics all land here.
    return { action: "deny", reason: "api allowlist" };
  }

  if (host === MEM0_HOST) {
    if (READ_METHODS.has(verb)) return { action: "forward" };
    if (verb === "POST" && MEM0_READ_POSTS.has(url.pathname)) return { action: "forward" };
    return { action: "deny", reason: "mem0 write" };
  }
  if (READ_METHODS.has(verb)) return { action: "forward" }; // browsing and page fetches
  if (verb === "POST" && AGENT_POST_HOSTS.has(host) && url.protocol === "https:") {
    return { action: "forward" };
  }
  return { action: "deny", reason: "agent allowlist" };
}

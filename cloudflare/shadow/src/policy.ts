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
  "*.pydantic.dev", // Logfire: the shadow must not write into production traces
  // Services that act on a plain GET, which the agent may otherwise send anywhere.
  "api.telegram.org",
  "ntfy.sh",
  "maker.ifttt.com",
  "hooks.zapier.com",
  "*.make.com",
];

/** Cloud SQL Auth Proxy control plane: the API's only outside HTTPS. */
const API_HOSTS = new Set(["sqladmin.googleapis.com", "oauth2.googleapis.com"]);

/**
 * The only POSTs the agent may send: model calls and read-only searches, by exact
 * path, as the pinned SDKs send them. Anything else on these hosts (Parallel task
 * runs with webhooks, mem0 adds, updates and deletes) is refused.
 */
const AGENT_POSTS: ReadonlyArray<readonly [string, RegExp]> = [
  ["generativelanguage.googleapis.com", /^\/v1(beta)?\/models\/[^/]+:(generateContent|streamGenerateContent)$/],
  ["api.perplexity.ai", /^\/search$/],
  ["api.parallel.ai", /^\/v1beta\/search$/],
  ["api.mem0.ai", /^\/v3\/memories\/search\/$/],
];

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
  // "example.com." is the same host as "example.com"; match on one spelling.
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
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

  if (READ_METHODS.has(verb)) return { action: "forward" }; // browsing and page fetches
  if (
    verb === "POST" &&
    url.protocol === "https:" &&
    AGENT_POSTS.some(([h, path]) => h === host && path.test(url.pathname))
  ) {
    return { action: "forward" };
  }
  return { action: "deny", reason: "agent allowlist" };
}

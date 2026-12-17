// The HTTP surface of the API, as the FastAPI app presents it: Starlette's
// routing order, the security headers, CORS, and FastAPI's error bodies.
// Every route is declared once, in a table; the table also produces the route
// contract that cloudflare/contract/diff.py compares with the GKE baseline.

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

// An error a route raises, rendered as FastAPI's {"detail": ...}.
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: unknown,
    // A body other than {"detail": ...}, as slowapi's 429 {"error": ...}.
    readonly body?: unknown,
  ) {
    super(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
}

export interface RateLimit {
  // The Rate Limiting binding that holds this limit.
  binding: string;
  // As slowapi writes it, for the 429 body and the contract.
  limit: string;
  key: "user_or_ip" | "ip";
}

export interface Route<C> {
  method: Method;
  // FastAPI's path template, e.g. /api/v1/tasks/{task_id}.
  path: string;
  auth: "none" | "user" | "admin";
  rateLimit?: RateLimit;
  // The success status, and the statuses the handler raises (the contract).
  status: number;
  raises: number[];
  // FastAPI's response_class, when not the default JSONResponse.
  responseClass?: string;
  // A Starlette mount (StaticFiles), which extract.py records by kind only.
  kind?: "static";
  handle(c: C, params: Record<string, string>): Promise<unknown>;
}

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=31536000; includeSubDomains; preload",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "geolocation=(), microphone=(), camera=()",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://*.webwhen.ai; frame-ancestors 'none'; object-src 'none'; base-uri 'self';",
};

// Starlette's CORSMiddleware with allow_methods=["*"]: this list, in this form.
const CORS_METHOD_LIST = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "QUERY"];
const CORS_METHODS = CORS_METHOD_LIST.join(", ");
const PREFLIGHT_VARY = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network";

export function corsOrigins(frontendUrl: string): Set<string> {
  return new Set([frontendUrl, "https://webwhen.ai", "https://www.webwhen.ai", "https://staging.webwhen.ai", "http://localhost:5173", "http://localhost:3000"]);
}

// Python's json.dumps(ensure_ascii=False, separators=(",", ":")) is
// JSON.stringify for the values a route returns.
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function errorResponse(e: HttpError): Response {
  return json(e.body ?? { detail: e.detail }, e.status);
}

interface Compiled<C> {
  route: Route<C>;
  pattern: RegExp;
  names: string[];
}

function compile<C>(route: Route<C>): Compiled<C> {
  const names: string[] = [];
  const source = route.path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{(\w+)\}/g, (_m, name: string) => {
    names.push(name);
    return "([^/]+)";
  });
  return { route, pattern: new RegExp(`^${source}$`), names };
}

export interface Handler<C> {
  routes: Route<C>[];
  // Starlette's order: a full match runs; a path that matches with another
  // method is a 405 naming the first such route's method; otherwise a path
  // that matches with its trailing slash toggled is a 307 there; else 404.
  dispatch(req: Request, run: (route: Route<C>, params: Record<string, string>) => Promise<Response>): Promise<Response>;
}

export function router<C>(routes: Route<C>[]): Handler<C> {
  const compiled = routes.map(compile);
  const match = (path: string) => compiled.map((c) => ({ c, m: c.pattern.exec(path) })).filter((x) => x.m !== null);
  return {
    routes,
    async dispatch(req, run) {
      const url = new URL(req.url);
      let path: string;
      try {
        path = decodeURIComponent(url.pathname);
      } catch {
        path = url.pathname;
      }
      const hits = match(path);
      const full = hits.find((h) => h.c.route.method === req.method);
      if (full) {
        const params = Object.fromEntries(full.c.names.map((n, i) => [n, full.m![i + 1]]));
        return run(full.c.route, params);
      }
      if (hits.length > 0) {
        const r = json({ detail: "Method Not Allowed" }, 405);
        r.headers.set("allow", hits[0].c.route.method);
        return r;
      }
      if (path !== "/") {
        // As Starlette: every trailing slash is stripped, or one is added.
        const toggle = (p: string) => (p.endsWith("/") ? p.replace(/\/+$/, "") : `${p}/`);
        if (match(toggle(path)).length > 0) {
          const to = new URL(url);
          to.pathname = toggle(url.pathname);
          return new Response(null, { status: 307, headers: { location: to.toString() } });
        }
      }
      return json({ detail: "Not Found" }, 404);
    },
  };
}

// The response middleware: CORS (Starlette's CORSMiddleware with credentials
// and every method and header allowed), then the security headers on every
// response.
export async function withMiddleware(req: Request, origins: Set<string>, inner: () => Promise<Response>): Promise<Response> {
  const origin = req.headers.get("origin");
  let res: Response;
  if (req.method === "OPTIONS" && origin !== null && req.headers.has("access-control-request-method")) {
    const failures: string[] = [];
    if (!origins.has(origin)) failures.push("origin");
    if (!CORS_METHOD_LIST.includes(req.headers.get("access-control-request-method")!)) failures.push("method");
    if (req.headers.has("access-control-request-private-network")) failures.push("private-network");
    const text = failures.length > 0 ? `Disallowed CORS ${failures.join(", ")}` : "OK";
    res = new Response(text, { status: failures.length > 0 ? 400 : 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    res.headers.set("vary", PREFLIGHT_VARY);
    if (origins.has(origin)) res.headers.set("access-control-allow-origin", origin);
    res.headers.set("access-control-allow-methods", CORS_METHODS);
    res.headers.set("access-control-max-age", "600");
    res.headers.set("access-control-allow-credentials", "true");
    const requested = req.headers.get("access-control-request-headers");
    if (requested !== null) res.headers.set("access-control-allow-headers", requested);
  } else {
    res = await inner();
    // A Response from fetch or a redirect can be immutable: copy it first.
    res = new Response(res.body, res);
    if (origin !== null) {
      // Any Origin gets the credentials header and Vary; only an allowed one
      // is named.
      res.headers.set("access-control-allow-credentials", "true");
      if (origins.has(origin)) res.headers.set("access-control-allow-origin", origin);
      res.headers.append("vary", "Origin");
    }
  }
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  return res;
}

// The route contract, in extract.py's form, for diff.py.
export function contract<C>(routes: Route<C>[]): object[] {
  return routes.map((r) =>
    r.kind === "static"
      ? { kind: r.kind, method: r.method, path: r.path }
      : {
    auth: r.auth,
    kind: "api",
    method: r.method,
    path: r.path,
    raises: [...r.raises].sort((a, b) => a - b),
    rate_limit: r.rateLimit ? [{ key: r.rateLimit.key === "ip" ? "get_remote_address" : "get_user_or_ip", limit: r.rateLimit.limit }] : [],
    response: { class: r.responseClass ?? "JSONResponse", status: r.status },
        },
  );
}

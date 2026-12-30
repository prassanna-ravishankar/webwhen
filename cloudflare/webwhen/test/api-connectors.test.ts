// /api/v1/connectors against api/routers/connectors.py, with a fake Composio
// that answers as the stub the SDK's requests were recorded against.
import { beforeAll, describe, expect, it } from "vitest";

import { CALLBACK_FAILED, CALLBACK_SUCCESS } from "../src/api/connectors";
import { apiEnv, call, E, newUser, setupApi } from "./api-helpers";

beforeAll(setupApi);

const C = "/api/v1/connectors";
const BASE = "https://composio.test";
const NOW = Date.parse("2031-05-06T07:08:09.123Z");

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "network";

function composio(plan: Record<string, Reply[]>) {
  const seen: { method: string; url: string; body: unknown; headers: Headers }[] = [];
  const fetch = async (input: Request | string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    seen.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init?.headers) });
    const path = new URL(url).pathname;
    const key = Object.keys(plan).find((k) => k === `${method} ${path}`) ?? Object.keys(plan).find((k) => `${method} ${path}`.startsWith(k));
    if (!key) throw new Error(`unplanned ${method} ${path}`);
    const q = plan[key];
    const r = q.length > 1 ? q.shift()! : q[0];
    if (r === "network") throw new TypeError("network down");
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}), { status: r.status, headers: { "content-type": "application/json", ...r.headers } });
  };
  return { seen, deps: { fetch, now: () => NOW, sleep: async () => {}, composioBaseUrl: BASE } };
}

const env = (extra: Record<string, string> = {}) => apiEnv({ COMPOSIO_API_KEY: "synthetic-key", API_URL: "https://api.example.test/", ...extra });
const LIST = "GET /api/v3/connected_accounts";
const CREATE = "POST /api/v3/connected_accounts";
const item = (id: string, status: string, toolkit: unknown = { slug: "notion" }, status_reason: string | null = null) => ({ id, status, toolkit, status_reason });
const page = (items: unknown[], next_cursor: string | null = null) => ({ items, next_cursor });

async function row(userId: string, slug: string, ca: string | null, status: string, extra: { connected_at?: string; last_used_at?: string; status_reason?: string } = {}) {
  await E.DB.prepare("INSERT INTO user_connectors (user_id, toolkit_slug, connected_account_id, status, status_reason, connected_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(userId, slug, ca, status, extra.status_reason ?? null, extra.connected_at ?? null, extra.last_used_at ?? null)
    .run();
}
const stored = (userId: string, slug: string) => E.DB.prepare("SELECT * FROM user_connectors WHERE user_id = ? AND toolkit_slug = ?").bind(userId, slug).first<Record<string, unknown>>();

describe("available", () => {
  it("lists the registry", async () => {
    const u = await newUser();
    const res = await call("GET", `${C}/available`, { token: u.token });
    expect(res.json.map((t: { slug: string }) => t.slug)).toEqual(["notion", "linear", "github"]);
    expect(Object.keys(res.json[0])).toEqual(["slug", "display_name", "description"]);
  });
});

describe("list", () => {
  it("merges local rows with Composio, in registry order, and reconciles ACTIVE", async () => {
    const u = await newUser();
    await row(u.userId, "github", "ca_g", "INITIATED", { status_reason: "old" });
    await row(u.userId, "notion", "ca_n", "ACTIVE", { connected_at: "2031-01-01T00:00:00.000000Z", last_used_at: "2031-02-01T00:00:00.500000Z" });
    await row(u.userId, "unknown", "ca_x", "ACTIVE");
    const cz = composio({ [LIST]: [{ status: 200, body: page([item("ca_n", "EXPIRED", "notion", "token expired"), item("ca_g", "ACTIVE", { slug: "github" })], "c2") }, { status: 200, body: page([]) }] });
    const res = await call("GET", C, { token: u.token, env: env(), deps: cz.deps });
    expect(res.status).toBe(200);
    expect(res.json).toEqual([
      { toolkit_slug: "notion", display_name: "Notion", status: "EXPIRED", status_reason: "token expired", connected_at: "2031-01-01T00:00:00Z", last_used_at: "2031-02-01T00:00:00.500000Z" },
      { toolkit_slug: "github", display_name: "GitHub", status: "ACTIVE", status_reason: null, connected_at: "2031-05-06T07:08:09.123000Z", last_used_at: null },
    ]);
    expect(await stored(u.userId, "github")).toMatchObject({ status: "ACTIVE", status_reason: null, connected_at: "2031-05-06T07:08:09.123000Z" });
    expect(cz.seen.map((s) => new URL(s.url).search)).toEqual([`?user_ids=${u.userId}`, `?cursor=c2&user_ids=${u.userId}`]);
    expect(cz.seen[0].headers.get("x-api-key")).toBe("synthetic-key");
  });

  it("falls back to local rows when Composio is not configured or answers without items", async () => {
    const u = await newUser();
    await row(u.userId, "linear", "ca_l", "INITIATED");
    for (const [e, cz] of [
      [env({ COMPOSIO_API_KEY: "" }), composio({})],
      [env(), composio({ [LIST]: [{ status: 200, body: { next_cursor: null } }] })],
      [env(), composio({ [LIST]: [{ status: 200, body: "not json", headers: { "content-type": "text/plain" } }] })],
    ] as const) {
      const res = await call("GET", C, { token: u.token, env: e, deps: cz.deps });
      expect(res.json).toEqual([{ toolkit_slug: "linear", display_name: "Linear", status: "INITIATED", status_reason: null, connected_at: null, last_used_at: null }]);
    }
  });

  it("answers 500 when Composio fails after retries, as the SDK's error escapes Python", async () => {
    const u = await newUser();
    const cz = composio({ [LIST]: [{ status: 503 }] });
    expect((await call("GET", C, { token: u.token, env: env(), deps: cz.deps })).status).toBe(500);
    expect(cz.seen.map((s) => s.headers.get("x-stainless-retry-count"))).toEqual(["0", "1", "2"]);
    const bad = composio({ [LIST]: [{ status: 400 }] });
    expect((await call("GET", C, { token: u.token, env: env(), deps: bad.deps })).status).toBe(500);
    expect(bad.seen.length).toBe(1);
  });

  it("answers 500 on a JSON response that does not parse", async () => {
    const u = await newUser();
    const cz = composio({ [LIST]: [{ status: 200, body: "not json" }] });
    expect((await call("GET", C, { token: u.token, env: env(), deps: cz.deps })).status).toBe(500);
  });

  it("skips malformed items and rejects an unknown status", async () => {
    const u = await newUser();
    await row(u.userId, "notion", "ca_n", "INITIATED");
    const ok = composio({ [LIST]: [{ status: 200, body: page([{ id: "x" }, item("ca_y", "ACTIVE", null), item("ca_n", "ACTIVE", "notion")]) }] });
    expect((await call("GET", C, { token: u.token, env: env(), deps: ok.deps })).json[0].status).toBe("ACTIVE");
    const bad = composio({ [LIST]: [{ status: 200, body: page([item("ca_z", "WEIRD")]) }] });
    expect((await call("GET", C, { token: u.token, env: env(), deps: bad.deps })).status).toBe(500);
  });
});

describe("connect", () => {
  const created = (val: Record<string, unknown>) => ({ status: 201, body: { id: "ca_new", connectionData: { authScheme: "OAUTH2", val } } });

  it("starts OAuth, stores INITIATED, returns the redirect", async () => {
    const u = await newUser();
    const cz = composio({ [LIST]: [{ status: 200, body: page([]) }], [CREATE]: [created({ status: "INITIATED", redirectUrl: "https://auth.example.test/x" })] });
    const res = await call("POST", `${C}/notion/connect`, { token: u.token, env: env(), deps: cz.deps });
    expect(res).toMatchObject({ status: 200, json: { redirect_url: "https://auth.example.test/x" } });
    expect(new URL(cz.seen[0].url).search).toBe(`?auth_config_ids=ac_aVNdb5ddTSeA&statuses=ACTIVE&user_ids=${u.userId}`);
    expect(cz.seen[1].body).toEqual({ auth_config: { id: "ac_aVNdb5ddTSeA" }, connection: { user_id: u.userId, callback_url: `https://api.example.test/api/v1/connectors/callback?user_id=${u.userId}` } });
    expect(await stored(u.userId, "notion")).toMatchObject({ connected_account_id: "ca_new", status: "INITIATED" });
  });

  it("404s an unknown toolkit before calling Composio", async () => {
    const u = await newUser();
    const cz = composio({});
    expect(await call("POST", `${C}/slack/connect`, { token: u.token, env: env(), deps: cz.deps })).toMatchObject({ status: 404, json: { detail: "Unknown toolkit: slack" } });
    expect(cz.seen).toEqual([]);
  });

  it("502s on ComposioClientError: no key, or a response missing its status", async () => {
    const u = await newUser();
    expect(await call("POST", `${C}/notion/connect`, { token: u.token, env: env({ COMPOSIO_API_KEY: "" }), deps: composio({}).deps })).toMatchObject({ status: 502, json: { detail: "Connection service unavailable" } });
    const cz = composio({ [LIST]: [{ status: 200, body: page([]) }], [CREATE]: [created({ redirectUrl: "https://a.example.test/" })] });
    expect((await call("POST", `${C}/notion/connect`, { token: u.token, env: env(), deps: cz.deps })).status).toBe(502);
  });

  it("stores the row, then 502s when no redirect comes back for a non-ACTIVE status", async () => {
    const u = await newUser();
    const cz = composio({ [LIST]: [{ status: 200, body: page([]) }], [CREATE]: [created({ status: "INITIATED" })] });
    expect(await call("POST", `${C}/github/connect`, { token: u.token, env: env(), deps: cz.deps })).toMatchObject({ status: 502, json: { detail: "Composio returned no redirect URL" } });
    expect(await stored(u.userId, "github")).toMatchObject({ status: "INITIATED" });
    const active = composio({ [LIST]: [{ status: 200, body: page([]) }], [CREATE]: [created({ status: "ACTIVE" })] });
    expect(await call("POST", `${C}/github/connect`, { token: u.token, env: env(), deps: active.deps })).toMatchObject({ status: 200, json: { redirect_url: null } });
  });

  it("reads the redirect only for OAUTH2 + INITIATED, as the SDK does", async () => {
    const u = await newUser();
    const cz = composio({ [LIST]: [{ status: 200, body: page([]) }], [CREATE]: [created({ status: "INITIALIZING", redirectUrl: "https://a.example.test/" })] });
    expect(await call("POST", `${C}/linear/connect`, { token: u.token, env: env(), deps: cz.deps })).toMatchObject({ status: 502, json: { detail: "Composio returned no redirect URL" } });
    expect(await stored(u.userId, "linear")).toMatchObject({ status: "INITIALIZING" });
  });

  it("answers 500 when an ACTIVE account already exists (the SDK's own error) or create has no connectionData", async () => {
    const u = await newUser();
    const dup = composio({ [LIST]: [{ status: 200, body: page([item("ca_1", "ACTIVE")]) }] });
    expect((await call("POST", `${C}/notion/connect`, { token: u.token, env: env(), deps: dup.deps })).status).toBe(500);
    expect(dup.seen.length).toBe(1);
    const odd = composio({ [LIST]: [{ status: 200, body: page([]) }], [CREATE]: [{ status: 201, body: { id: "ca_new" } }] });
    expect((await call("POST", `${C}/notion/connect`, { token: u.token, env: env(), deps: odd.deps })).status).toBe(500);
  });
});

describe("disconnect", () => {
  it("revokes at Composio, deletes the row, 204", async () => {
    const u = await newUser();
    await row(u.userId, "notion", "ca/n 1", "ACTIVE");
    const cz = composio({ "DELETE /api/v3/connected_accounts/": [{ status: 200, body: { success: true } }] });
    expect((await call("DELETE", `${C}/notion`, { token: u.token, env: env(), deps: cz.deps })).status).toBe(204);
    expect(cz.seen[0].url).toBe(`${BASE}/api/v3/connected_accounts/ca%2Fn%201`);
    expect(await stored(u.userId, "notion")).toBeNull();
  });

  it("404s when not connected; deletes locally without a Composio call when there is no account id or no key", async () => {
    const u = await newUser();
    expect(await call("DELETE", `${C}/notion`, { token: u.token, env: env(), deps: composio({}).deps })).toMatchObject({ status: 404, json: { detail: "Not connected" } });
    await row(u.userId, "notion", null, "FAILED");
    await row(u.userId, "linear", "ca_l", "ACTIVE");
    const cz = composio({});
    expect((await call("DELETE", `${C}/notion`, { token: u.token, env: env(), deps: cz.deps })).status).toBe(204);
    expect((await call("DELETE", `${C}/linear`, { token: u.token, env: env({ COMPOSIO_API_KEY: "" }), deps: cz.deps })).status).toBe(204);
    expect(cz.seen).toEqual([]);
  });

  it("answers 500 and keeps the row when Composio's delete fails or answers an empty JSON body", async () => {
    const u = await newUser();
    await row(u.userId, "github", "ca_g", "ACTIVE");
    for (const r of [{ status: 404 }, { status: 200, body: "" }]) {
      const cz = composio({ "DELETE /api/v3/connected_accounts/": [r] });
      expect((await call("DELETE", `${C}/github`, { token: u.token, env: env(), deps: cz.deps })).status).toBe(500);
      expect(await stored(u.userId, "github")).not.toBeNull();
    }
  });
});

describe("callback", () => {
  const cb = (q: string) => call("GET", `${C}/callback?${q}`, { env: env() });

  it("completes only a row /connect created, and is idempotent", async () => {
    const u = await newUser();
    await row(u.userId, "notion", "ca_n", "INITIATED");
    const ok = await cb(`user_id=${u.userId}&status=Success&connectedAccountId=ca_n&appName=NOTION`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(ok.text).toBe(CALLBACK_SUCCESS);
    expect(await stored(u.userId, "notion")).toMatchObject({ status: "ACTIVE" });
    expect((await cb(`user_id=${u.userId}&status=failed&connectedAccountId=ca_n&appName=notion`)).text).toBe(CALLBACK_SUCCESS);
    // A spoofed account id for the same user and toolkit.
    expect((await cb(`user_id=${u.userId}&status=success&connectedAccountId=ca_evil&appName=notion`)).text).toBe(CALLBACK_FAILED);
  });

  it("records a failed auth", async () => {
    const u = await newUser();
    await row(u.userId, "linear", "ca_l", "INITIALIZING");
    expect((await cb(`user_id=${u.userId}&status=denied&connectedAccountId=ca_l&appName=linear`)).text).toBe(CALLBACK_FAILED);
    expect(await stored(u.userId, "linear")).toMatchObject({ status: "FAILED", status_reason: "callback_status=denied" });
  });

  it("shows failure without params, and 422s a bad user_id or a missing status", async () => {
    const u = await newUser();
    expect((await cb(`user_id=${u.userId}&status=success`)).text).toBe(CALLBACK_FAILED);
    const bad = await cb("user_id=nope&status=success");
    expect(bad.status).toBe(422);
    expect(bad.json.detail.map((d: { loc: string[]; type: string }) => [d.loc.join("."), d.type])).toEqual([["query.user_id", "uuid_parsing"]]);
    const missing = await cb(`user_id=${u.userId}`);
    expect(missing.json.detail.map((d: { loc: string[]; type: string }) => [d.loc.join("."), d.type])).toEqual([["query.status", "missing"]]);
    // A UUID in another form is normalized before the lookup.
    await row(u.userId, "github", "ca_g", "INITIATED");
    expect((await cb(`user_id=${u.userId.replaceAll("-", "").toUpperCase()}&status=success&connectedAccountId=ca_g&appName=github`)).text).toBe(CALLBACK_SUCCESS);
  });
});

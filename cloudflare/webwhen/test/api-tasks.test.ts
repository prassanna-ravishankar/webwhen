// The API's HTTP surface, auth and /api/v1/tasks, against the FastAPI app it
// replaces. Reference values (422 bodies, uuid5, bcrypt hashes) were produced
// by the backend's own code. Synthetic data only.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import accepted from "../../contract/accepted.json";
import baseline from "../../contract/fixtures/gke-api.json";
import type { ApiDeps } from "../src/api/app";
import { uuid5Dns } from "../src/api/auth";
import { routeContract } from "../src/api/routes";
import { d1Time } from "../src/watch/time";
import { addJwk, apiEnv, call, E, id, jwksFetchCount, newUser, ORIGIN, rsa, RUN_KID, seq, setupApi, token, watchOf } from "./api-helpers";

beforeAll(setupApi);

const frozen = (ms: number) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
};
afterEach(() => {
  vi.useRealTimers();
});

describe("/health", () => {
  const put = (checkedAt: string, report: string) =>
    E.DB.prepare("INSERT INTO health_report (id, checked_at, report) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET checked_at = excluded.checked_at, report = excluded.report")
      .bind(checkedAt, report)
      .run();
  const empty = { paused: false, active: 1, overdue: [], stuck: [], drift: [], errors: [] };

  it("is 503 degraded with findings, 503 stale when old, unparseable or not a report", async () => {
    await put(new Date().toISOString(), JSON.stringify({ ...empty, stuck: ["e1"] }));
    expect(await call("GET", "/health")).toMatchObject({ status: 503, json: { status: "degraded", stuck: 1 } });
    await put(new Date(Date.now() - 46 * 60_000).toISOString(), JSON.stringify(empty));
    expect(await call("GET", "/health")).toMatchObject({ status: 503, json: { status: "stale" } });
    await put("not a time", JSON.stringify(empty));
    expect(await call("GET", "/health")).toMatchObject({ status: 503, json: { status: "stale" } });
    await put(new Date().toISOString(), "{}");
    expect(await call("GET", "/health")).toMatchObject({ status: 503, json: { status: "stale" } });
    await put(new Date().toISOString(), JSON.stringify(empty));
    expect(await call("GET", "/health")).toMatchObject({ status: 200, json: { status: "healthy" } });
    await E.DB.prepare("DELETE FROM health_report").run();
  });
});

describe("HTTP surface", () => {
  it("adds the security headers, and routes as Starlette: 404, 405 with Allow, 307 to the slashed path", async () => {
    // No health report yet: stale, 503.
    expect(await call("GET", "/health")).toMatchObject({ status: 503, json: { status: "stale", checked_at: null } });
    const report = { paused: false, active: 2, overdue: [], stuck: [], drift: [], errors: [] };
    await E.DB.prepare("INSERT INTO health_report (id, checked_at, report) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET checked_at = excluded.checked_at, report = excluded.report")
      .bind(new Date().toISOString(), JSON.stringify(report))
      .run();
    const health = await call("GET", "/health");
    expect(health).toMatchObject({ status: 200, json: { status: "healthy", overdue: 0, stuck: 0, drift: 0, errors: 0 } });
    expect(Object.keys(health.json)).not.toContain("active");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await call("GET", "/contract-probe/no-such-route")).toMatchObject({ status: 404, json: { detail: "Not Found" } });
    const wrong = await call("DELETE", "/health");
    expect(wrong).toMatchObject({ status: 405, json: { detail: "Method Not Allowed" } });
    expect(wrong.headers.get("allow")).toBe("GET");
    // The first route for the path names the method, as Starlette does.
    expect((await call("PATCH", "/api/v1/tasks/")).headers.get("allow")).toBe("POST");
    const slash = await call("GET", "/api/v1/tasks?state=active");
    expect(slash.status).toBe(307);
    expect(slash.headers.get("location")).toBe("https://api.webwhen.ai/api/v1/tasks/?state=active");
    // Every trailing slash is stripped, as Starlette's rstrip("/").
    expect((await call("GET", "/api/v1/tasks/feed//")).headers.get("location")).toBe("https://api.webwhen.ai/api/v1/tasks/feed");
  });

  it("answers CORS as Starlette's middleware: preflight, allowed and other origins", async () => {
    const pre = await call("OPTIONS", "/api/v1/tasks/", {
      headers: { origin: ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    expect(pre.status).toBe(200);
    expect(pre.json).toBe("OK");
    expect(Object.fromEntries([...pre.headers].filter(([k]) => k.startsWith("access-control")))).toEqual({
      "access-control-allow-origin": ORIGIN,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT, QUERY",
      "access-control-allow-headers": "authorization,content-type",
      "access-control-max-age": "600",
    });
    expect(pre.headers.get("vary")).toBe("Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network");
    const denied = await call("OPTIONS", "/api/v1/tasks/", { headers: { origin: "https://evil.example.test", "access-control-request-method": "POST" } });
    expect(denied).toMatchObject({ status: 400, json: "Disallowed CORS origin" });
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    const method = await call("OPTIONS", "/api/v1/tasks/", { headers: { origin: ORIGIN, "access-control-request-method": "TRACE", "access-control-request-private-network": "true" } });
    expect(method).toMatchObject({ status: 400, json: "Disallowed CORS method, private-network" });
    const allowed = await call("GET", "/health", { headers: { origin: ORIGIN } });
    expect([allowed.headers.get("access-control-allow-origin"), allowed.headers.get("access-control-allow-credentials"), allowed.headers.get("vary")]).toEqual([ORIGIN, "true", "Origin"]);
    // Starlette sends the credentials header and Vary for any origin; it names only an allowed one.
    const other = await call("GET", "/health", { headers: { origin: "https://evil.example.test" } });
    expect([other.headers.get("access-control-allow-origin"), other.headers.get("access-control-allow-credentials"), other.headers.get("vary")]).toEqual([null, "true", "Origin"]);
    expect((await call("GET", "/health")).headers.get("vary")).toBeNull();
  });
});

describe("auth", () => {
  it("rejects as the Python provider does, with its texts and no WWW-Authenticate", async () => {
    const none = await call("GET", "/api/v1/tasks/");
    expect(none).toMatchObject({ status: 401, json: { detail: "Not authenticated" } });
    expect(none.headers.get("www-authenticate")).toBeNull();
    expect(await call("GET", "/api/v1/tasks/", { headers: { authorization: "Basic abc" } })).toMatchObject({ status: 401, json: { detail: "Not authenticated" } });
    expect(await call("GET", "/api/v1/tasks/", { token: "contract-probe-invalid-token" })).toMatchObject({
      status: 401,
      json: { detail: "Token verification failed: Token is invalid and could not be verified." },
    });
    expect(await call("GET", "/api/v1/tasks/", { token: await token("user_x", { exp: Math.floor(Date.now() / 1000) - 60 }) })).toMatchObject({
      status: 401,
      json: { detail: "Token verification failed: Token has expired and is no longer valid." },
    });
    const other = await rsa();
    expect(await call("GET", "/api/v1/tasks/", { token: await token("user_x", {}, other.privateKey) })).toMatchObject({
      status: 401,
      json: { detail: "Token verification failed: Token signature is invalid and could not be verified." },
    });
    const unconfigured = apiEnv({ CLERK_SECRET_KEY: undefined });
    expect(await call("GET", "/api/v1/tasks/", { token: await token("user_x"), env: unconfigured })).toMatchObject({
      status: 503,
      json: { detail: "Clerk authentication not configured" },
    });
  });

  it("accepts a token signed by any key in the instance JWKS, chosen by kid", async () => {
    // A secret of its own: @clerk/backend caches the JWKS per secret key.
    const env = apiEnv({ CLERK_SECRET_KEY: "sk_test_rotation" });
    const before = jwksFetchCount();
    const u = await newUser();
    expect(await call("GET", "/api/v1/tasks/", { token: u.token, env })).toMatchObject({ status: 200 });
    expect(jwksFetchCount()).toBe(before + 1);
    expect(await call("GET", "/api/v1/tasks/", { token: await token(u.clerk), env })).toMatchObject({ status: 200 });
    expect(jwksFetchCount()).toBe(before + 1); // cached

    // The instance's second key: its kid is not cached yet, so the JWKS is
    // fetched again and the token verifies with that key.
    const second = await rsa();
    const kid = `${RUN_KID}:jwk_second`;
    await addJwk(second.publicKey, kid);
    expect(await call("GET", "/api/v1/tasks/", { token: await token(u.clerk, {}, second.privateKey, { kid }), env })).toMatchObject({ status: 200 });
    expect(jwksFetchCount()).toBe(before + 2);
    // Each key verifies only its own kid's tokens.
    expect(await call("GET", "/api/v1/tasks/", { token: await token(u.clerk, {}, second.privateKey), env })).toMatchObject({
      status: 401,
      json: { detail: "Token verification failed: Token signature is invalid and could not be verified." },
    });

    // A kid the JWKS doesn't hold, even signed by a real key, is a 401.
    expect(await call("GET", "/api/v1/tasks/", { token: await token(u.clerk, {}, undefined, { kid: "ins_unknown" }), env })).toMatchObject({
      status: 401,
      json: { detail: "Token verification failed: Unable to find a signing key in JWKS that matches the kid of the provided session token." },
    });
    // So is a token without the session-token category (the cutover's `cat` check).
    expect(await call("GET", "/api/v1/tasks/", { token: await token(u.clerk, {}, undefined, { cat: undefined }), env })).toMatchObject({
      status: 401,
      json: { detail: "Token verification failed: Token is invalid and could not be verified." },
    });
  });

  it("a signed-in user without a row gets Python's uuid5 id", async () => {
    // uuid.uuid5(uuid.NAMESPACE_DNS, "auth:user_2synthetic"), computed in Python.
    expect(await uuid5Dns("auth:user_2synthetic")).toBe("4338f71b-93dc-561d-a49b-69fc717e6f12");
    expect(await call("GET", "/api/v1/tasks/", { token: await token("user_2synthetic") })).toMatchObject({ status: 200, json: [] });
  });

  it("verifies API keys hashed by Python's bcrypt, and records their use", async () => {
    const u = await newUser();
    const key = "sk_synthetic_contract_key_0123456789abcdefghij";
    const keyId = id("d1");
    // bcrypt.hashpw(key, bcrypt.gensalt()) in Python: cost 12, as production.
    await E.DB.prepare("INSERT INTO api_keys (id, user_id, key_prefix, key_hash, name) VALUES (?, ?, ?, ?, 'probe')")
      .bind(keyId, u.userId, `${key.slice(0, 15)}...`, "$2b$12$u92KIqQvcIyStiyeB.qV4esXLsiRBNlu7SpeRdbT4ziloMJWXgul2")
      .run();
    expect(await call("GET", "/api/v1/tasks/", { token: key })).toMatchObject({ status: 200, json: [] });
    const used = await E.DB.prepare("SELECT last_used_at FROM api_keys WHERE id = ?").bind(keyId).first<string>("last_used_at");
    expect(used).not.toBeNull();
    expect(await call("GET", "/api/v1/tasks/", { token: `${key}x` })).toMatchObject({ status: 401, json: { detail: "Invalid API key" } });
    await E.DB.prepare("UPDATE api_keys SET is_active = 0 WHERE id = ?").bind(keyId).run();
    expect(await call("GET", "/api/v1/tasks/", { token: key })).toMatchObject({ status: 401, json: { detail: "Invalid API key" } });
  });

  it("authenticates before validating, as FastAPI resolves the auth dependency first", async () => {
    expect(await call("PUT", "/api/v1/tasks/not-a-uuid", { body: { name: 5 } })).toMatchObject({ status: 401 });
  });
});

describe("validation (FastAPI's 422)", () => {
  it("lists every error in Pydantic's shape, path then query then body", async () => {
    const u = await newUser();
    // The same request against FastAPI gives these first errors (types and locations).
    const r = await call("PUT", "/api/v1/tasks/zz", { token: u.token, body: { name: 5, state: "x", notifications: [{ type: "sms" }, 3], attached_connector_slugs: "a" } });
    expect(r.status).toBe(422);
    expect(r.json.detail).toEqual([
      { type: "uuid_parsing", loc: ["path", "task_id"], msg: "Input should be a valid UUID, invalid character: found `z` at 1", input: "zz", ctx: { error: "invalid character: found `z` at 1" } },
      { type: "string_type", loc: ["body", "name"], msg: "Input should be a valid string", input: 5 },
      { type: "enum", loc: ["body", "state"], msg: "Input should be 'active', 'paused' or 'completed'", input: "x", ctx: { expected: "'active', 'paused' or 'completed'" } },
      { type: "literal_error", loc: ["body", "notifications", 0, "type"], msg: "Input should be 'email' or 'webhook'", input: "sms", ctx: { expected: "'email' or 'webhook'" } },
      { type: "model_attributes_type", loc: ["body", "notifications", 1], msg: "Input should be a valid dictionary or object to extract fields from", input: 3 },
      { type: "list_type", loc: ["body", "attached_connector_slugs"], msg: "Input should be a valid list", input: "a" },
    ]);
    expect((await call("POST", "/api/v1/tasks/", { token: u.token, body: {} })).json.detail).toEqual([
      { type: "missing", loc: ["body", "search_query"], msg: "Field required", input: {} },
    ]);
    expect((await call("POST", "/api/v1/tasks/", { token: u.token })).json.detail).toEqual([{ type: "missing", loc: ["body"], msg: "Field required", input: null }]);
    expect((await call("POST", "/api/v1/tasks/", { token: u.token, raw: "{bad", headers: { "content-type": "application/json" } })).json.detail[0]).toMatchObject({
      type: "json_invalid",
      loc: ["body", 1],
    });
    expect((await call("POST", "/api/v1/tasks/", { token: u.token, raw: '{"search_query":"q"}', headers: { "content-type": "text/plain" } })).json.detail[0]).toMatchObject({
      type: "model_attributes_type",
      loc: ["body"],
    });
    expect((await call("GET", "/api/v1/tasks/feed?limit=0", { token: u.token })).json.detail).toEqual([
      { type: "greater_than_equal", loc: ["query", "limit"], msg: "Input should be greater than or equal to 1", input: "0", ctx: { ge: 1 } },
    ]);
    // strict_content_type: a body without a JSON content type is text, and fails the model.
    expect((await call("POST", "/api/v1/tasks/", { token: u.token, raw: '{"search_query":"q"}' })).json.detail[0]).toMatchObject({ type: "model_attributes_type", loc: ["body"] });
    expect((await call("GET", "/api/v1/tasks/feed?limit=101", { token: u.token })).json.detail[0]).toMatchObject({ type: "less_than_equal", loc: ["query", "limit"] });
    // A repeated parameter counts by its last value, as Starlette's QueryParams.get.
    expect((await call("GET", "/api/v1/tasks/feed?limit=5&limit=500", { token: u.token })).status).toBe(422);
    expect((await call("GET", "/api/v1/tasks/feed?limit=500&limit=5.0", { token: u.token })).status).toBe(200);
    expect((await call("PATCH", "/api/v1/tasks/00000000-0000-4000-8000-000000000000/visibility", { token: u.token, body: { is_public: 2 } })).json.detail[0]).toMatchObject({ type: "bool_parsing" });
    expect((await call("PATCH", "/api/v1/tasks/00000000-0000-4000-8000-000000000000/visibility", { token: u.token, body: { is_public: " true " } })).json.detail[0]).toMatchObject({ type: "bool_parsing" });
    // An unhyphenated, uppercase id parses, as Pydantic's UUID does.
    expect((await call("GET", "/api/v1/tasks/0000000000004000800000000000000A", { token: u.token })).status).toBe(404);
  });
});

describe("tasks", () => {
  let now = Date.parse("2030-03-04T09:00:00Z");
  const deps = (extra: ApiDeps = {}): ApiDeps => ({ now: () => now, ...extra });
  beforeEach(() => {
    now += 3_600_000;
  });

  async function create(u: { token: string }, body: Record<string, unknown> = {}) {
    const r = await call("POST", "/api/v1/tasks/", { token: u.token, body: { search_query: "Has the synthetic widget shipped?", ...body }, deps: deps() });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    return r.json;
  }

  it("creates a watch: the Task shape, defaults, notifications stored in full, and the watch armed a minute out", async () => {
    const u = await newUser();
    const t = await create(u, { name: "Widget", notifications: [{ type: "email", address: "me@example.test" }, { type: "webhook", url: "https://hooks.example.test/in" }], context: { k: 1 } });
    expect(Object.keys(t)).toEqual([
      "name", "state", "search_query", "condition_description", "notifications", "attached_connector_slugs", "id", "user_id", "created_at", "updated_at",
      "state_changed_at", "last_known_state", "last_execution_id", "last_execution", "next_run", "immediate_execution_error", "context", "is_public",
      "view_count", "subscriber_count", "forked_from_task_id",
    ]);
    expect(t).toMatchObject({
      name: "Widget",
      state: "active",
      condition_description: "Has the synthetic widget shipped?",
      notifications: [
        { type: "email", address: "me@example.test", template: null, url: null, method: "POST", headers: null },
        { type: "webhook", address: null, template: null, url: "https://hooks.example.test/in", method: "POST", headers: null },
      ],
      user_id: u.userId,
      next_run: new Date(now + 60_000).toISOString().replace(".000Z", "Z"),
      immediate_execution_error: null,
      context: { k: 1 },
      is_public: false,
      last_execution: null,
    });
    expect(t).not.toHaveProperty("webhook_secret");
    const row = await E.DB.prepare("SELECT notification_channels, notification_email, webhook_url, webhook_secret FROM tasks WHERE id = ?").bind(t.id).first<Record<string, string>>();
    expect(row).toMatchObject({ notification_channels: '["email","webhook"]', notification_email: "me@example.test", webhook_url: "https://hooks.example.test/in" });
    expect(row?.webhook_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await (await watchOf(t.id)).pendingWakes()).map((w) => w.atMs)).toEqual([now + 60_000]);
  });

  it("a paused create arms nothing; run_immediately opens a pending run and arms it now", async () => {
    // Run now arms its wake at the agent's Date.now(): freeze it at the test's
    // clock (years ahead), so the wake does not fire during the test.
    frozen(now);
    const u = await newUser();
    const paused = await create(u, { state: "paused" });
    expect(await (await watchOf(paused.id)).pendingWakes()).toEqual([]);
    const t = await create(u, { name: "Now", run_immediately: true });
    expect(t.immediate_execution_error).toBeNull();
    expect(await E.DB.prepare("SELECT status FROM task_executions WHERE task_id = ?").bind(t.id).all()).toMatchObject({ results: [{ status: "pending" }] });
    const wakes = await (await watchOf(t.id)).pendingWakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0].atMs).toBe(wakes[0].dueAtMs);
    expect(wakes[0].atMs).toBeLessThan(now + 60_000);
    // A start that cannot run is reported on the task, as str(HTTPException).
    const busy = await call("POST", "/api/v1/tasks/", {
      token: u.token,
      body: { search_query: "q", name: "Busy", run_immediately: true },
      deps: deps({ schedule: { seed: async () => {}, stop: async () => {}, runNow: async () => null } }),
    });
    expect(busy.json.immediate_execution_error).toBe("409: Task is already running or pending. Use force=true to override.");
  });

  it("POST /execute runs an owned watch now; force replaces an open run; others get 404", async () => {
    // Run now arms its wake at the agent's Date.now(): freeze it at the test's
    // clock (years ahead), so the wake does not fire during the test.
    frozen(now);
    const u = await newUser();
    const other = await newUser();
    const t = await create(u, { state: "paused" });
    expect(await call("POST", `/api/v1/tasks/${t.id}/execute`, { token: other.token, deps: deps() })).toMatchObject({ status: 404, json: { detail: "Task not found" } });
    const first = await call("POST", `/api/v1/tasks/${t.id}/execute`, { token: u.token, deps: deps() });
    expect(first.status).toBe(200);
    expect(Object.keys(first.json)).toEqual(["task_id", "status", "result", "error_message", "notification", "grounding_sources", "id", "started_at", "completed_at", "created_at"]);
    expect(first.json).toMatchObject({ task_id: t.id, status: "pending", result: null, completed_at: null, notification: null });
    const second = await call("POST", `/api/v1/tasks/${t.id}/execute`, { token: u.token, deps: deps() });
    expect(second.json.id).not.toBe(first.json.id);
    const { results } = await E.DB.prepare("SELECT id, status FROM task_executions WHERE task_id = ? ORDER BY status").bind(t.id).all();
    expect(results).toEqual([
      { id: first.json.id, status: "cancelled" },
      { id: second.json.id, status: "pending" },
    ]);
    const busy = await call("POST", `/api/v1/tasks/${t.id}/execute`, {
      token: u.token,
      deps: deps({ schedule: { seed: async () => {}, stop: async () => {}, runNow: async () => null } }),
    });
    expect(busy).toMatchObject({ status: 409, json: { detail: "Task is running now. Try again when this run finishes." } });
  });

  it("a paused create with run_immediately runs once and arms nothing after", async () => {
    // Run now arms its wake at the agent's Date.now(): freeze it at the test's
    // clock (years ahead), so the wake does not fire during the test.
    frozen(now);
    const u = await newUser();
    const t = await create(u, { state: "paused", run_immediately: true });
    expect(t.immediate_execution_error).toBeNull();
    const w = await watchOf(t.id);
    expect(await w.pendingWakes()).toHaveLength(1);
    // A delete removes it.
    expect((await call("DELETE", `/api/v1/tasks/${t.id}`, { token: u.token, deps: deps() })).status).toBe(204);
    expect(await w.pendingWakes()).toEqual([]);
    // A pause keeps a manual run still to come.
    const a = await create(u, { name: "Active" });
    expect((await call("POST", `/api/v1/tasks/${a.id}/execute`, { token: u.token, deps: deps() })).status).toBe(200);
    expect((await call("PUT", `/api/v1/tasks/${a.id}`, { token: u.token, body: { state: "paused" }, deps: deps() })).status).toBe(200);
    expect(await (await watchOf(a.id)).pendingWakes()).toHaveLength(1);
  });

  it("refuses bad notifications and the active limit with Python's texts; a failed schedule removes the row", async () => {
    const u = await newUser();
    const bad = (notifications: unknown[]) => call("POST", "/api/v1/tasks/", { token: u.token, body: { search_query: "q", notifications }, deps: deps() });
    expect((await bad([{ type: "webhook", url: "http://hooks.example.test" }])).json).toEqual({ detail: "Invalid notification: Webhook URL must use HTTPS" });
    expect((await bad([{ type: "email" }])).json).toEqual({ detail: "Invalid notification: Email address required" });
    expect((await bad([{ type: "email", address: "a@example.test" }, { type: "email", address: "b@example.test" }])).json.detail).toMatch(/^Multiple notifications of the same type/);

    const limited = apiEnv({ MAX_ACTIVE_TASKS_PER_USER: "1" });
    await call("POST", "/api/v1/tasks/", { token: u.token, body: { search_query: "q", name: "one" }, env: limited, deps: deps() });
    expect(await call("POST", "/api/v1/tasks/", { token: u.token, body: { search_query: "q", name: "two" }, env: limited, deps: deps() })).toMatchObject({
      status: 429,
      json: { detail: "Maximum of 1 active tasks reached. Complete or pause existing tasks first." },
    });

    const broken = deps({ schedule: { seed: async () => Promise.reject(new Error("watch down")), stop: async () => {}, runNow: async () => null } });
    expect(await call("POST", "/api/v1/tasks/", { token: u.token, body: { search_query: "q", name: "three" }, deps: broken })).toMatchObject({
      status: 500,
      json: { detail: "Failed to create schedule: watch down" },
    });
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND name = 'three'").bind(u.userId).first<number>("n")).toBe(0);
  });

  it("lists newest first with the latest run embedded, and filters by state", async () => {
    const u = await newUser();
    const a = await create(u, { name: "A" });
    const b = await create(u, { name: "B", state: "paused" });
    const execId = id("c1");
    await E.DB.batch([
      E.DB.prepare("INSERT INTO task_executions (id, task_id, status, started_at, completed_at, result, notification) VALUES (?, ?, 'success', ?, ?, ?, 'It shipped.')").bind(
        execId,
        a.id,
        d1Time(now),
        "2030-03-04T09:00:00.123456Z",
        JSON.stringify({ evidence: "e", notification: "It shipped." }),
      ),
      E.DB.prepare("UPDATE tasks SET last_execution_id = ?, last_known_state = ? WHERE id = ?").bind(execId, '{"evidence":"e"}', a.id),
    ]);
    const all = (await call("GET", "/api/v1/tasks/", { token: u.token })).json;
    expect(all.map((t: { name: string }) => t.name)).toEqual(["B", "A"]);
    expect(all[1].last_known_state).toEqual({ evidence: "e" });
    expect(all[1].last_execution).toEqual({
      task_id: a.id,
      status: "success",
      result: { evidence: "e", notification: "It shipped.", metadata: { changed: true, current_state: null } },
      error_message: null,
      notification: "It shipped.",
      grounding_sources: null,
      id: execId,
      started_at: new Date(now).toISOString().replace(".000Z", "Z"),
      completed_at: "2030-03-04T09:00:00.123456Z",
      created_at: null,
    });
    expect((await call("GET", "/api/v1/tasks/?state=paused", { token: u.token })).json.map((t: { id: string }) => t.id)).toEqual([b.id]);
  });

  it("shows a public watch to others without its notifications, and counts the view; a private one is 404", async () => {
    const owner = await newUser();
    const other = await newUser();
    const t = await create(owner, { notifications: [{ type: "email", address: "me@example.test" }] });
    expect(await call("GET", `/api/v1/tasks/${t.id}`, { token: other.token })).toMatchObject({ status: 404, json: { detail: "Task not found" } });
    expect(await call("PATCH", `/api/v1/tasks/${t.id}/visibility`, { token: other.token, body: { is_public: true } })).toMatchObject({ status: 404 });
    expect(await call("PATCH", `/api/v1/tasks/${t.id}/visibility`, { token: owner.token, body: { is_public: true } })).toMatchObject({ status: 200, json: { is_public: true } });
    const seen = await call("GET", `/api/v1/tasks/${t.id}`, { token: other.token });
    expect(seen.json).toMatchObject({ id: t.id, notifications: [], is_public: true, view_count: 0 });
    expect((await call("GET", `/api/v1/tasks/${t.id}`, { token: owner.token })).json).toMatchObject({ notifications: [{ type: "email" }], view_count: 1 });
  });

  it("updates fields; a new hook URL gets a new secret and the same URL keeps it; updated_at is not touched", async () => {
    const u = await newUser();
    const t = await create(u, { notifications: [{ type: "webhook", url: "https://hooks.example.test/a" }] });
    const secret = () => E.DB.prepare("SELECT webhook_secret FROM tasks WHERE id = ?").bind(t.id).first<string>("webhook_secret");
    const first = await secret();
    const put = (body: unknown) => call("PUT", `/api/v1/tasks/${t.id}`, { token: u.token, body, deps: deps() });
    const same = await put({ name: "Renamed", notifications: [{ type: "webhook", url: "https://hooks.example.test/a" }] });
    expect(same.json).toMatchObject({ name: "Renamed", updated_at: t.updated_at });
    expect(await secret()).toBe(first);
    await put({ notifications: [{ type: "webhook", url: "https://hooks.example.test/b" }] });
    expect(await secret()).not.toBe(first);
    expect((await put({})).json).toMatchObject({ name: "Renamed", last_execution: null });
    expect(await put({ name: "x" })).toMatchObject({ status: 200 });
    const other = await newUser();
    expect(await call("PUT", `/api/v1/tasks/${t.id}`, { token: other.token, body: { name: "y" } })).toMatchObject({ status: 404, json: { detail: "Task not found" } });
  });

  it("pausing stops the watch, resuming arms it a minute out; an invalid move or a schedule failure rolls the update back", async () => {
    const u = await newUser();
    const t = await create(u, { name: "Before" });
    const put = (body: unknown, extra: ApiDeps = {}) => call("PUT", `/api/v1/tasks/${t.id}`, { token: u.token, body, deps: deps(extra) });

    expect((await put({ state: "paused" })).json).toMatchObject({ state: "paused" });
    expect(await (await watchOf(t.id)).pendingWakes()).toEqual([]);
    expect(await put({ name: "Changed", state: "completed" })).toMatchObject({
      status: 400,
      json: { detail: "Invalid state transition: Cannot transition from paused to completed" },
    });
    const row = () => E.DB.prepare("SELECT name, state, next_run FROM tasks WHERE id = ?").bind(t.id).first<Record<string, string>>();
    expect(await row()).toMatchObject({ name: "Before", state: "paused" });

    const resumed = await put({ state: "active" });
    expect(resumed.json).toMatchObject({ state: "active", next_run: new Date(now + 60_000).toISOString().replace(".000Z", "Z") });
    expect((await (await watchOf(t.id)).pendingWakes()).map((w) => w.atMs)).toEqual([now + 60_000]);

    const broken = { schedule: { seed: async () => {}, stop: async () => Promise.reject(new Error("watch down")), runNow: async () => null } };
    expect(await put({ name: "Changed", state: "paused" }, broken)).toMatchObject({
      status: 500,
      json: { detail: "Failed to change task state: watch down. Task update rolled back." },
    });
    expect(await row()).toMatchObject({ name: "Before", state: "active" });
  });

  it("deletes: 204, the watch disarmed, then 404", async () => {
    const u = await newUser();
    const t = await create(u);
    const del = await call("DELETE", `/api/v1/tasks/${t.id}`, { token: u.token, deps: deps() });
    expect(del.status).toBe(204);
    expect(del.json).toBe("");
    expect(await (await watchOf(t.id)).pendingWakes()).toEqual([]);
    expect(await call("DELETE", `/api/v1/tasks/${t.id}`, { token: u.token, deps: deps() })).toMatchObject({ status: 404, json: { detail: "Task not found" } });
  });

  it("forks: a public watch is copied paused without its notifications and counts a subscriber; names do not collide", async () => {
    const owner = await newUser();
    const other = await newUser();
    const t = await create(owner, { name: "Source", notifications: [{ type: "email", address: "me@example.test" }] });
    expect(await call("POST", `/api/v1/tasks/${t.id}/fork`, { token: other.token, body: {} })).toMatchObject({ status: 404 });
    await call("PATCH", `/api/v1/tasks/${t.id}/visibility`, { token: owner.token, body: { is_public: true } });
    const fork = (await call("POST", `/api/v1/tasks/${t.id}/fork`, { token: other.token, body: {} })).json;
    expect(fork).toMatchObject({ name: "Source (Copy)", state: "paused", notifications: [], forked_from_task_id: t.id, user_id: other.userId, is_public: false });
    expect((await call("POST", `/api/v1/tasks/${t.id}/fork`, { token: other.token, body: {} })).json.name).toBe("Source (Copy 2)");
    expect(await E.DB.prepare("SELECT subscriber_count FROM tasks WHERE id = ?").bind(t.id).first<number>("subscriber_count")).toBe(2);
    const own = (await call("POST", `/api/v1/tasks/${t.id}/fork`, { token: owner.token, body: { name: "Mine" } })).json;
    expect(own).toMatchObject({ name: "Mine", notifications: [{ type: "email", address: "me@example.test" }] });
    expect(await E.DB.prepare("SELECT subscriber_count FROM tasks WHERE id = ?").bind(t.id).first<number>("subscriber_count")).toBe(2);
  });

  it("lists runs and notifications newest first; others see no error text; the feed has only successful notifications", async () => {
    const owner = await newUser();
    const other = await newUser();
    const t = await create(owner);
    const run = (status: string, at: number, notification: string | null, error: string | null) =>
      E.DB.prepare("INSERT INTO task_executions (id, task_id, status, started_at, notification, error_message) VALUES (?, ?, ?, ?, ?, ?)").bind(
        id("c2"),
        t.id,
        status,
        d1Time(at),
        notification,
        error,
      );
    await E.DB.batch([run("success", now - 3000, "first", null), run("failed", now - 2000, null, "boom"), run("success", now - 1000, "second", null)]);
    const runs = (await call("GET", `/api/v1/tasks/${t.id}/executions`, { token: owner.token })).json;
    expect(runs.map((r: { status: string }) => r.status)).toEqual(["success", "failed", "success"]);
    expect(runs[1].error_message).toBe("boom");
    expect((await call("GET", `/api/v1/tasks/${t.id}/notifications?limit=1`, { token: owner.token })).json.map((r: { notification: string }) => r.notification)).toEqual(["second"]);
    expect(await call("GET", `/api/v1/tasks/${t.id}/executions`, { token: other.token })).toMatchObject({ status: 404 });
    await E.DB.prepare("UPDATE tasks SET is_public = 1 WHERE id = ?").bind(t.id).run();
    expect((await call("GET", `/api/v1/tasks/${t.id}/executions`, { token: other.token })).json[1].error_message).toBeNull();
    const feed = (await call("GET", "/api/v1/tasks/feed", { token: owner.token })).json;
    expect(feed.map((r: { notification: string }) => r.notification)).toEqual(["second", "first"]);
    expect(feed[0]).toMatchObject({ task_name: t.name, task_search_query: t.search_query, task_is_public: true, task_user_id: owner.userId });
  });

  it("rate-limits task creation to 10 a minute per token, with slowapi's body", async () => {
    const u = await newUser();
    const results: number[] = [];
    for (let i = 0; i < 11; i++) {
      results.push((await call("POST", "/api/v1/tasks/", { token: u.token, body: { search_query: "q", name: `burst ${i}`, state: "paused" }, deps: deps() })).status);
    }
    expect(results.slice(0, 10).every((s) => s === 200)).toBe(true);
    const last = await call("POST", "/api/v1/tasks/", { token: u.token, body: { search_query: "q", name: "burst x", state: "paused" }, deps: deps() });
    expect(last).toMatchObject({ status: 429, json: { error: "Rate limit exceeded: 10 per 1 minute" } });
  });

  it("applies the limit after auth and validation, as slowapi's route decorator does", async () => {
    const u = await newUser();
    for (let i = 0; i < 12; i++) expect((await call("POST", "/api/v1/tasks/", { token: "contract-probe-invalid-token", body: { search_query: "q" } })).status).toBe(401);
    for (let i = 0; i < 12; i++) expect((await call("POST", "/api/v1/tasks/", { token: u.token, body: {} })).status).toBe(422);
    expect((await call("POST", "/api/v1/tasks/", { token: u.token, body: { search_query: "q", state: "paused" }, deps: deps() })).status).toBe(200);
  });
});

describe("tasks: access and edges", () => {
  let now = Date.parse("2031-01-01T00:00:00Z");
  const deps = (extra: ApiDeps = {}): ApiDeps => ({ now: () => now, ...extra });
  beforeEach(() => {
    now += 3_600_000;
  });
  const create = async (u: { token: string }, body: Record<string, unknown> = {}) =>
    (await call("POST", "/api/v1/tasks/", { token: u.token, body: { search_query: "q", ...body }, deps: deps() })).json;

  it("another user cannot delete, publish or see the feed of a watch, even a public one", async () => {
    const owner = await newUser();
    const other = await newUser();
    const t = await create(owner, { name: "Mine" });
    await E.DB.prepare("UPDATE tasks SET is_public = 1 WHERE id = ?").bind(t.id).run();
    await E.DB.prepare("INSERT INTO task_executions (id, task_id, status, started_at, notification) VALUES (?, ?, 'success', ?, 'n')").bind(id("c3"), t.id, d1Time(now)).run();
    expect(await call("DELETE", `/api/v1/tasks/${t.id}`, { token: other.token, deps: deps() })).toMatchObject({ status: 404 });
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = ?").bind(t.id).first<number>("n")).toBe(1);
    expect((await (await watchOf(t.id)).pendingWakes()).length).toBe(1);
    expect(await call("PATCH", `/api/v1/tasks/${t.id}/visibility`, { token: other.token, body: { is_public: false } })).toMatchObject({ status: 404 });
    expect((await call("GET", "/api/v1/tasks/feed", { token: other.token })).json).toEqual([]);
    expect((await call("GET", "/api/v1/tasks/feed", { token: owner.token })).json).toHaveLength(1);
  });

  it("an update stores only the notification fields sent; a failed transition restores every changed column", async () => {
    const u = await newUser();
    const t = await create(u, { notifications: [{ type: "webhook", url: "https://hooks.example.test/a" }] });
    const cols = () =>
      E.DB.prepare("SELECT name, notifications, notification_channels, notification_email, webhook_url, webhook_secret, state FROM tasks WHERE id = ?").bind(t.id).first();
    const before = await cols();
    const put = (body: unknown, extra: ApiDeps = {}) => call("PUT", `/api/v1/tasks/${t.id}`, { token: u.token, body, deps: deps(extra) });
    const broken = { schedule: { seed: async () => {}, stop: async () => Promise.reject(new Error("watch down")), runNow: async () => null } };
    expect((await put({ name: "N", notifications: [{ type: "email", address: "a@example.test" }], state: "paused" }, broken)).status).toBe(500);
    expect(await cols()).toEqual(before);
    expect((await put({ notifications: [{ type: "email", address: "a@example.test" }] })).json.notifications).toEqual([
      { type: "email", address: "a@example.test", template: null, url: null, method: "POST", headers: null },
    ]);
    expect(await E.DB.prepare("SELECT notifications FROM tasks WHERE id = ?").bind(t.id).first<string>("notifications")).toBe('[{"type":"email","address":"a@example.test"}]');
  });

  it("completes and reactivates; a negative run limit fails as Postgres does", async () => {
    const u = await newUser();
    const t = await create(u);
    const put = (state: string) => call("PUT", `/api/v1/tasks/${t.id}`, { token: u.token, body: { state }, deps: deps() });
    expect((await put("completed")).json.state).toBe("completed");
    expect(await (await watchOf(t.id)).pendingWakes()).toEqual([]);
    expect((await put("active")).json.state).toBe("active");
    expect((await (await watchOf(t.id)).pendingWakes()).length).toBe(1);
    expect((await call("GET", `/api/v1/tasks/${t.id}/executions?limit=-1`, { token: u.token })).status).toBe(500);
  });

  it("a fork that cannot find a free name is a 409 and counts no subscriber", async () => {
    const owner = await newUser();
    const other = await newUser();
    const t = await create(owner, { name: "Src" });
    await E.DB.prepare("UPDATE tasks SET is_public = 1 WHERE id = ?").bind(t.id).run();
    for (const name of ["Src (Copy)", "Src (Copy 2)", "Src (Copy 3)"]) await create(other, { name, state: "paused" });
    expect(await call("POST", `/api/v1/tasks/${t.id}/fork`, { token: other.token, body: {} })).toMatchObject({
      status: 409,
      json: { detail: "Failed to generate unique task name after multiple attempts. Please provide a custom name." },
    });
    expect(await E.DB.prepare("SELECT subscriber_count FROM tasks WHERE id = ?").bind(t.id).first<number>("subscriber_count")).toBe(0);
  });
});

describe("route contract", () => {
  it("matches the GKE baseline for every route served", () => {
    const base = new Map((baseline as { routes: Record<string, unknown>[] }).routes.map((r) => [`${r.method} ${r.path}`, r]));
    for (const r of routeContract() as Record<string, unknown>[]) {
      const b = base.get(`${r.method} ${r.path}`);
      // Added since the move, and listed as such.
      if (!b && `routes ${r.method} ${r.path}` in accepted) continue;
      expect(b, `${r.method} ${r.path}`).toBeDefined();
      // A difference listed in accepted.json (by its diff.py name, without globs) is skipped.
      if (b!.kind === "static") {
        expect(r, `${r.method} ${r.path}`).toEqual(b);
        continue;
      }
      const want: Record<string, unknown> = { auth: b!.auth, rate_limit: b!.rate_limit, raises: b!.raises, response: { status: (b!.response as { status: number }).status } };
      for (const field of Object.keys(want)) if (`routes ${r.method} ${r.path} ${field}` in accepted) delete want[field];
      expect({ ...r }, `${r.method} ${r.path}`).toMatchObject(want);
    }
  });
});

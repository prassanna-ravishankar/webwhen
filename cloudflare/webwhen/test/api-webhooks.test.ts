// /api/v1/webhooks, against the behaviour of api/routers/webhooks.py.
import { beforeAll, describe, expect, it } from "vitest";

import { sign } from "../src/deliver/signature";
import { call, E, id, newUser, setupApi } from "./api-helpers";
import verifyCorpus from "./fixtures/verify-corpus.json";

beforeAll(setupApi);

const W = "/api/v1/webhooks";
const NOW = Date.parse("2031-03-04T05:06:07.890Z");

describe("webhook config", () => {
  it("reads an unset config as Python does", async () => {
    const u = await newUser();
    expect((await call("GET", `${W}/config`, { token: u.token })).json).toEqual({ url: null, secret: null, enabled: false });
  });

  it("normalizes the URL, makes a secret once, and keeps it when the URL is cleared", async () => {
    const u = await newUser();
    const set = await call("PUT", `${W}/config`, { token: u.token, body: { webhook_url: "HTTPS://Hooks.Example.COM", enabled: true } });
    expect(set.status).toBe(200);
    const secret = (set.json as { secret: string }).secret;
    expect(set.json).toEqual({ url: "https://hooks.example.com/", secret, enabled: true });
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await call("GET", `${W}/config`, { token: u.token })).json).toEqual({ url: "https://hooks.example.com/", secret, enabled: true });
    expect((await call("PUT", `${W}/config`, { token: u.token, body: { webhook_url: "https://other.example.com/x" } })).json).toEqual({
      url: "https://other.example.com/x",
      secret,
      enabled: false,
    });
    expect((await call("PUT", `${W}/config`, { token: u.token, body: {} })).json).toEqual({ url: null, secret, enabled: false });
  });

  it("answers 500 for a lone surrogate, as Python fails to render the 422", async () => {
    const u = await newUser();
    const raw = '{"webhook_url": "https://example.com/a\\ud800b"}';
    expect((await call("PUT", `${W}/config`, { token: u.token, raw, headers: { "content-type": "application/json" } })).status).toBe(500);
  });

  it("validates the URL as HttpUrl", async () => {
    const u = await newUser();
    const res = await call("PUT", `${W}/config`, { token: u.token, body: { webhook_url: "ftp://example.com/" } });
    expect(res.status).toBe(422);
    expect((res.json as { detail: { type: string; loc: string[] }[] }).detail.map((d) => [d.loc.join("."), d.type])).toEqual([["body.webhook_url", "url_scheme"]]);
  });
});

describe("webhook test delivery", () => {
  function receiver(status: number, text = "") {
    const seen: { url: string; headers: Headers; body: string }[] = [];
    const fetch = async (input: Request | string, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body) });
      return new Response(text, { status });
    };
    return { seen, deps: { now: () => NOW, fetch } };
  }

  it("posts a signed sample event and reports the status", async () => {
    const u = await newUser();
    const r = receiver(204);
    const res = await call("POST", `${W}/test`, { token: u.token, body: { webhook_url: "https://hooks.example.com", webhook_secret: "s3cret" }, deps: r.deps });
    expect(res).toMatchObject({ status: 200, json: { success: true, message: "Webhook delivered successfully (HTTP 204)" } });
    const [hit] = r.seen;
    expect(hit.url).toBe("https://hooks.example.com/");
    const event = JSON.parse(hit.body);
    expect(Object.keys(event)).toEqual(["id", "event_type", "created_at", "object", "api_version", "data"]);
    expect(event).toMatchObject({ event_type: "task.condition_met", created_at: Math.floor(NOW / 1000), object: "event", api_version: "v1" });
    expect(event.id).toMatch(/^test_[0-9a-f]{16}$/);
    expect(event.data).toEqual({
      task: { id: "test_task_id", name: "Test Task", search_query: "Test query", condition_description: "Test condition" },
      execution: { id: "test_execution_id", notification: "Test notification text", completed_at: "2031-03-04T05:06:07.890000" },
      result: { answer: "Test answer", grounding_sources: [] },
    });
    expect(hit.headers.get("X-Webwhen-Delivery")).toBe(event.id);
    expect(hit.headers.get("X-Webwhen-Signature")).toBe(await sign(hit.body, "s3cret", Math.floor(NOW / 1000)));
  });

  it("signs with an empty secret, as Python's hmac does", async () => {
    const u = await newUser();
    const r = receiver(200);
    const res = await call("POST", `${W}/test`, { token: u.token, body: { webhook_url: "https://hooks.example.com/", webhook_secret: "" }, deps: r.deps });
    expect(res.status).toBe(200);
    expect(r.seen[0].headers.get("X-Webwhen-Signature")).toBe(await sign(r.seen[0].body, "", Math.floor(NOW / 1000)));
  });

  it("validates the URL before a lone surrogate in the secret fails the signing", async () => {
    const u = await newUser();
    const send = (url: string) =>
      call("POST", `${W}/test`, { token: u.token, raw: `{"webhook_url": "${url}", "webhook_secret": "\\ud800"}`, headers: { "content-type": "application/json" }, deps: receiver(200).deps });
    expect((await send("x")).status).toBe(422);
    expect((await send("https://hooks.example.com/")).status).toBe(500);
  });

  it("answers 400 with the failure", async () => {
    const u = await newUser();
    const res = await call("POST", `${W}/test`, { token: u.token, body: { webhook_url: "https://hooks.example.com/", webhook_secret: "s" }, deps: receiver(500, "nope").deps });
    expect(res).toMatchObject({ status: 400, json: { detail: "Webhook delivery failed: HTTP 500: nope" } });
  });
});

describe("webhook verify", () => {
  // Status and exact body recorded from the Python router
  // (fixtures/make_verify_corpus.py); a 500's body is not compared.
  for (const c of verifyCorpus as { body_b64: string; status: number; response: string | null }[]) {
    const raw = Uint8Array.from(atob(c.body_b64), (ch) => ch.charCodeAt(0));
    const name = new TextDecoder().decode(raw).slice(0, 50);
    it(`${JSON.stringify(name)} (${raw.length} bytes) answers ${c.status}`, async () => {
      const res = await call("POST", `${W}/verify`, { raw, headers: { "content-type": "application/json" } });
      expect(res.status).toBe(c.status);
      if (c.response !== null) expect(res.text).toBe(c.response);
    });
  }
});

describe("webhook deliveries", () => {
  it("lists the caller's deliveries newest first, or one task's; 404 for another's task", async () => {
    const u = await newUser();
    const other = await newUser();
    const [t1, t2, t3] = [id("b2"), id("b2"), id("b2")];
    for (const [t, owner] of [[t1, u.userId], [t2, u.userId], [t3, other.userId]]) {
      await E.DB.prepare("INSERT INTO tasks (id, user_id, name, search_query, condition_description) VALUES (?, ?, ?, 'q', 'c')").bind(t, owner, t).run();
    }
    const d = [id("d2"), id("d2"), id("d2"), id("d2")];
    const add = (did: string, task: string, at: string, delivered: string | null) =>
      E.DB.prepare("INSERT INTO webhook_deliveries (id, task_id, webhook_url, payload, http_status, attempt_number, delivered_at, created_at) VALUES (?, ?, 'https://h.example.com/', '{}', 200, 1, ?, ?)")
        .bind(did, task, delivered, at)
        .run();
    await add(d[0], t1, "2031-01-01T00:00:00.000000Z", "2031-01-01T00:00:01.500000Z");
    await add(d[1], t2, "2031-01-02T00:00:00.000000Z", null);
    await add(d[2], t1, "2031-01-03T00:00:00.000000Z", null);
    await add(d[3], t3, "2031-01-04T00:00:00.000000Z", null);
    const all = (await call("GET", `${W}/deliveries`, { token: u.token })).json as Record<string, unknown>[];
    expect(all.map((r) => r.id)).toEqual([d[2], d[1], d[0]]);
    expect(Object.keys(all[2])).toEqual(["id", "task_id", "webhook_url", "http_status", "attempt_number", "delivered_at", "failed_at", "error_message", "created_at"]);
    expect(all[2]).toMatchObject({ delivered_at: "2031-01-01T00:00:01.500000+00:00", failed_at: null, created_at: "2031-01-01T00:00:00+00:00", http_status: 200 });
    expect(((await call("GET", `${W}/deliveries?task_id=${t1}&limit=1`, { token: u.token })).json as Row[]).map((r) => r.id)).toEqual([d[2]]);
    expect(await call("GET", `${W}/deliveries?task_id=${t3}`, { token: u.token })).toMatchObject({ status: 404, json: { detail: "Task not found" } });
    expect((await call("GET", `${W}/deliveries?task_id=nope`, { token: u.token })).status).toBe(500);
  });
});

type Row = Record<string, unknown>;

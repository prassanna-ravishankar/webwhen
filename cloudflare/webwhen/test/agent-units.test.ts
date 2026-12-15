import { describe, expect, it } from "vitest";

import { clearRequest, costOf, gatewayConfig, SpendCapReached, startSpend } from "../eval/entry";

import { gatewayBase, gatewayFetch, GatewayRefused, lastUsage, type GatewayConfig, type RunCapacity, type SpendGuard } from "../src/agent/model";
import { canonical, checkSalvaged, evidenceDigest } from "../src/agent/salvage";
import { htmlToText } from "../src/agent/tools";

const config: GatewayConfig = {
  accountId: "acct0",
  gatewayId: "webwhen-dev",
  token: "gw-token",
  keys: { primary: "key-primary", fallback: "key-fallback" },
  metadata: { env: "dev", lane: "phase2", arm: "A" },
};
const base = gatewayBase(config);
const url = `${base}/v1beta/models/gemini-3.5-flash-lite:generateContent`;
const ok = (body: unknown = { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 7, thoughtsTokenCount: 3 }, modelVersion: "m1" }) =>
  Response.json(body, { headers: { "cf-aig-log-id": "log-1" } });

function harness(statuses: number[] = [], guardError?: Error) {
  const sent: { url: string; headers: Headers }[] = [];
  const events: string[] = [];
  const reports: Parameters<SpendGuard["after"]>[0][] = [];
  const guard: SpendGuard = {
    before: async () => {
      events.push("before");
      if (guardError) throw guardError;
    },
    after: async (u) => {
      events.push("after");
      reports.push(u);
    },
  };
  const capacity: RunCapacity = { primaryExhausted: false, quotaHits: 0 };
  const http: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    sent.push({ url: req.url, headers: req.headers });
    events.push("http");
    const status = statuses.shift() ?? 200;
    return status === 200 ? ok() : new Response("busy", { status });
  };
  const f = gatewayFetch(config, guard, capacity, http, async () => {});
  return { f, sent, events, reports, capacity };
}

describe("gateway fetch", () => {
  it("refuses Google directly and any other gateway", async () => {
    const { f, sent } = harness();
    await expect(f("https://generativelanguage.googleapis.com/v1beta/models/x:generateContent")).rejects.toThrow(GatewayRefused);
    await expect(f(url.replace("webwhen-dev", "webwhen-prod"))).rejects.toThrow(GatewayRefused);
    await expect(f(`https://gateway.ai.cloudflare.com/v1/acct0/webwhen-dev-evil/google-ai-studio/x`)).rejects.toThrow(GatewayRefused);
    expect(sent).toHaveLength(0);
  });

  it("sends the primary key, the gateway token and the labels; reports usage", async () => {
    const { f, sent, reports } = harness();
    await (await f(url, { method: "POST", body: "{}", headers: { "x-goog-api-key": "placeholder" } })).text();
    await f(url, { method: "POST", body: "{}" }); // waits for the first report
    expect(sent[0].headers.get("x-goog-api-key")).toBe("key-primary");
    expect(sent[0].headers.get("cf-aig-authorization")).toBe("Bearer gw-token");
    expect(JSON.parse(sent[0].headers.get("cf-aig-metadata")!)).toEqual({ env: "dev", lane: "phase2", arm: "A" });
    expect(reports[0]).toEqual({ model: "m1", inputTokens: 100, outputTokens: 10, logId: "log-1" });
  });

  it("asks the guard before every request and makes none it refuses", async () => {
    const { f, sent } = harness([], new Error("weekly cap reached"));
    await expect(f(url, { method: "POST", body: "{}" })).rejects.toThrow("weekly cap reached");
    expect(sent).toHaveLength(0);
  });

  it("a request waits until the previous response's usage is reported", async () => {
    const { f, events } = harness();
    const first = await f(url, { method: "POST", body: "{}" });
    await f(url, { method: "POST", body: "{}" });
    await first.text();
    expect(events.slice(0, 5)).toEqual(["before", "http", "after", "before", "http"]);
  });

  it("moves to the fallback key after a 429 and stays there for the run", async () => {
    const { f, sent, capacity } = harness([429]);
    expect((await f(url, { method: "POST", body: "{}" })).status).toBe(200);
    await f(url, { method: "POST", body: "{}" });
    expect(sent.map((s) => s.headers.get("x-goog-api-key"))).toEqual(["key-primary", "key-fallback", "key-fallback"]);
    expect(capacity).toEqual({ primaryExhausted: true, quotaHits: 1 });
  });

  it("retries the fallback twice on 429, then gives up", async () => {
    const { f, sent } = harness([429, 429, 429, 429]);
    expect((await f(url, { method: "POST", body: "{}" })).status).toBe(429);
    expect(sent.map((s) => s.headers.get("x-goog-api-key"))).toEqual(["key-primary", "key-fallback", "key-fallback", "key-fallback"]);
  });

  it("a 503 on the primary tries the fallback once, but keeps the primary for later requests", async () => {
    const { f, sent, capacity } = harness([503]);
    await f(url, { method: "POST", body: "{}" });
    await f(url, { method: "POST", body: "{}" });
    expect(sent.map((s) => s.headers.get("x-goog-api-key"))).toEqual(["key-primary", "key-fallback", "key-primary"]);
    expect(capacity.primaryExhausted).toBe(false);
  });

  it("reads usage from a streamed (SSE) response: the last chunk wins", () => {
    const sse = [
      `data: {"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":1},"modelVersion":"m2"}`,
      `data: {"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":9,"thoughtsTokenCount":2}}`,
    ].join("\n\n");
    expect(lastUsage(sse)).toEqual({ input: 50, output: 11, model: "m2" });
  });
});

describe("salvage checks", () => {
  it("keeps only plain web URLs, lowercasing scheme and host", () => {
    expect(canonical("HTTPS://Example.TEST/Path?Q=1")).toBe("https://example.test/Path?Q=1");
    expect(canonical("javascript:alert(1)")).toBeNull();
    expect(canonical("https://user:pw@example.test/")).toBeNull();
    expect(canonical("https://example.test:99999/")).toBeNull();
    expect(canonical("https://exa mple.test/")).toBeNull();
  });

  it("sends whole results up to the cap and lists only those as citable", () => {
    const ev = [
      { tool: "t", url: "https://a.test/1", text: "x".repeat(50) },
      { tool: "t", url: "https://a.test/2", text: "y".repeat(500) },
      { tool: "t", url: "https://a.test/3", text: "z" },
    ];
    const { digest, citable } = evidenceDigest(ev, 120);
    expect([...citable]).toEqual(["https://a.test/1", "https://a.test/3"]);
    expect(digest).not.toContain("y");
  });

  it("a not-met salvage keeps only citable sources", () => {
    const r = checkSalvaged({ evidence: "e", sources: ["https://a.test/1", "https://b.test/"], confidence: 40, notification: null }, new Set(["https://a.test/1"]));
    expect(r).toMatchObject({ outcome: "not_met", verdict: { sources: ["https://a.test/1"] } });
  });
});

describe("plain fetcher text", () => {
  it("drops scripts, styles and tags, and decodes entities", () => {
    const html = `<html><head><style>p{}</style><script>var a=1</script></head><body><h1>Title</h1><p>One &amp; two</p><div>three<br>four</div></body></html>`;
    expect(htmlToText(html)).toBe("Title\nOne & two\nthree\nfour");
  });
});

describe("eval spend cap", () => {
  it("clears a request only while it fits under $12 for the week", () => {
    expect(() => clearRequest(0)).not.toThrow();
    expect(() => clearRequest(11.9)).not.toThrow();
    expect(() => clearRequest(11.96)).toThrow(SpendCapReached);
    expect(() => clearRequest(30)).toThrow(SpendCapReached);
  });

  it("refuses everything when the week's starting spend is missing or unreadable", () => {
    expect(startSpend("1.25")).toBe(1.25);
    for (const raw of [undefined, "", "abc", "NaN", "-1", "Infinity"]) expect(() => startSpend(raw)).toThrow(SpendCapReached);
  });

  it("prices conservatively: a million output tokens is $3", () => {
    expect(costOf(1_000_000, 0)).toBe(0.5);
    expect(costOf(0, 1_000_000)).toBe(3);
  });

  it("eval traffic may only name webwhen-dev", () => {
    const env = { GATEWAY_ID: "webwhen-prod", ACCOUNT_ID: "a", GATEWAY_TOKEN: "t", GEMINI_PRIMARY: "k", GEMINI_FALLBACK: "", EVAL_RUN_ID: "r" };
    expect(() => gatewayConfig(env as never, {})).toThrow(/only use webwhen-dev/);
    const ok = gatewayConfig({ ...env, GATEWAY_ID: "webwhen-dev" } as never, { arm: "A" });
    expect(ok).toMatchObject({
      gatewayId: "webwhen-dev",
      keys: { primary: "k", fallback: undefined },
      metadata: { env: "dev", lane: "phase2", run: "r", arm: "A" },
    });
  });
});

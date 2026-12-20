import { describe, expect, it } from "vitest";

import { clearRequest, costOf, fakePage, gatewayConfig, reserveFor, searchProxy, SpendCapReached, startSpend } from "../eval/entry";

import { gatewayBase, gatewayFetch, GatewayRefused, lastUsage, MAX_OUTPUT_TOKENS, type GatewayConfig, type RunCapacity, type SpendGuard, type Usage } from "../src/agent/model";
import { canonical, checkSalvaged, evidenceDigest } from "../src/agent/salvage";
import { htmlToText, RunTools } from "../src/agent/tools";
import { fitTokens } from "../src/agent/judge";

const config: GatewayConfig = {
  accountId: "acct0",
  gatewayId: "webwhen-dev",
  token: "gw-token",
  keys: { primary: "key-primary", fallback: "key-fallback" },
  metadata: { env: "dev", lane: "phase2" },
};
const base = gatewayBase(config);
const url = `${base}/v1beta/models/gemini-3.5-flash-lite:generateContent`;
const ok = (body: unknown = { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 7, thoughtsTokenCount: 3 }, modelVersion: "m1" }) =>
  Response.json(body, { headers: { "cf-aig-log-id": "log-1" } });

function harness(statuses: number[] = [], guardError?: Error, reply: () => Response = () => ok()) {
  const sent: { url: string; headers: Headers; redirect: RequestInit["redirect"] }[] = [];
  const events: string[] = [];
  const reports: Usage[] = [];
  const reserved: number[] = [];
  const settledHeld: number[] = [];
  const bodies: string[] = [];
  const guard: SpendGuard = {
    reserve: async (bytes) => {
      events.push("reserve");
      if (guardError) throw guardError;
      reserved.push(bytes);
      return 0.1 + reserved.length; // a distinct amount per request
    },
    settle: async (u, held) => {
      events.push("settle");
      reports.push(u);
      settledHeld.push(held);
    },
  };
  const capacity: RunCapacity = { primaryExhausted: false, quotaHits: 0 };
  const http: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    sent.push({ url: req.url, headers: req.headers, redirect: init?.redirect });
    bodies.push(await req.text());
    events.push("http");
    const status = statuses.shift() ?? 200;
    if (status === 200) return reply();
    if (status === 302) return new Response(null, { status, headers: { location: "https://elsewhere.test/" } });
    return new Response("busy", { status });
  };
  const f = gatewayFetch(config, guard, capacity, http, async () => {});
  const settled = () => new Promise((r) => setTimeout(r, 20));
  return { f, sent, events, reports, capacity, settled, reserved, settledHeld, bodies };
}

describe("gateway fetch", () => {
  it("refuses Google directly and any other gateway", async () => {
    const { f, sent } = harness();
    await expect(f("https://generativelanguage.googleapis.com/v1beta/models/x:generateContent")).rejects.toThrow(GatewayRefused);
    await expect(f(url.replace("webwhen-dev", "webwhen-prod"))).rejects.toThrow(GatewayRefused);
    await expect(f(`https://gateway.ai.cloudflare.com/v1/acct0/webwhen-dev-evil/google-ai-studio/x`)).rejects.toThrow(GatewayRefused);
    expect(sent).toHaveLength(0);
  });

  it("sends the primary key, the gateway token and the labels; settles usage", async () => {
    const { f, sent, reports, settled } = harness();
    await (await f(url, { method: "POST", body: "{}", headers: { "x-goog-api-key": "placeholder" } })).text();
    await settled();
    expect(sent[0].headers.get("x-goog-api-key")).toBe("key-primary");
    expect(sent[0].headers.get("cf-aig-authorization")).toBe("Bearer gw-token");
    expect(JSON.parse(sent[0].headers.get("cf-aig-metadata")!)).toEqual({ env: "dev", lane: "phase2" });
    expect(reports[0]).toEqual({ model: "m1", inputTokens: 100, outputTokens: 10, logId: "log-1" });
  });

  it("refuses a redirect instead of following it with the keys", async () => {
    const { f, sent, reports } = harness([302]);
    await expect(f(url, { method: "POST", body: "{}" })).rejects.toThrow(GatewayRefused);
    expect(sent).toHaveLength(1);
    expect(sent[0].redirect).toBe("manual");
    expect(reports).toHaveLength(0); // its reserve stays booked
  });

  it("asks the guard before every request and makes none it refuses", async () => {
    const { f, sent } = harness([], new Error("weekly cap reached"));
    await expect(f(url, { method: "POST", body: "{}" })).rejects.toThrow("weekly cap reached");
    expect(sent).toHaveLength(0);
  });

  it("books a reserve before every send, so an unread response is never unbooked", async () => {
    const { f, events, settled } = harness();
    await f(url, { method: "POST", body: "{}" });
    await f(url, { method: "POST", body: "{}" });
    await settled();
    expect(events.filter((e) => e !== "settle")).toEqual(["reserve", "http", "reserve", "http"]);
    expect(events.filter((e) => e === "settle")).toHaveLength(2);
  });

  it("an error answer settles at zero; a reply without usage keeps its reserve", async () => {
    const errored = harness([400]);
    await errored.f(url, { method: "POST", body: "{}" });
    expect(errored.reports).toEqual([{ model: "none", inputTokens: 0, outputTokens: 0, logId: null }]);
    const bare = harness([], undefined, () => Response.json({ candidates: [] }));
    await (await bare.f(url, { method: "POST", body: "{}" })).text();
    await bare.settled();
    expect(bare.events).toEqual(["reserve", "http"]);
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

  it("reads a JSON reply as JSON even when its text contains 'data:', and throws without usage", () => {
    const json = JSON.stringify({ candidates: [{ content: { parts: [{ text: "Metadata:\ndata: x" }] } }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 } });
    expect(lastUsage(json)).toEqual({ input: 9, output: 4, model: null });
    expect(() => lastUsage(JSON.stringify({ candidates: [] }))).toThrow(/no usageMetadata/);
    expect(() => lastUsage("data: {}\n\n")).toThrow(/no usageMetadata/);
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
    const r = checkSalvaged({ evidence: "e", sources: ["https://a.test/1", "https://b.test/"], confidence: 40, notification: null }, new Set(["https://a.test/1"]), "no answer");
    expect(r).toMatchObject({ outcome: "not_met", verdict: { sources: ["https://a.test/1"] } });
  });

  it("a salvaged verdict always carries next_run and topic, as null when unset", () => {
    const r = checkSalvaged({ evidence: "e", sources: [], confidence: 0, notification: null }, new Set(), "no answer");
    expect(r.verdict.next_run).toBeNull();
    expect(r.verdict.topic).toBeNull();
  });

  it("an uncited salvage names the limit that ended the run", () => {
    const v = { evidence: "e", sources: ["https://b.test/"], confidence: 90, notification: "It shipped." };
    expect(checkSalvaged(v, new Set(), "request_limit of 15").verdict.evidence).toMatch(/^Inconclusive: the run reached its request_limit of 15 and/);
    expect(checkSalvaged(v, new Set(), "no answer").verdict.evidence).toMatch(/^Inconclusive: the run ended without an answer and/);
  });
});

describe("plain fetcher text", () => {
  it("drops scripts, styles and tags, and decodes entities", () => {
    const html = `<html><head><style>p{}</style><script>var a=1</script></head><body><h1>Title</h1><p>One &amp; two</p><div>three<br>four</div></body></html>`;
    expect(htmlToText(html)).toBe("Title\nOne & two\nthree\nfour");
  });

  it("leaves no tag behind when removals nest", () => {
    expect(htmlToText("a<scr<script>x</script>ipt>alert(1)</script>b")).not.toMatch(/<script/i);
    expect(htmlToText("a<!<!--x-->--><b>c</b>")).not.toMatch(/<!--|<b>/);
    expect(htmlToText("<p>1 &lt;script&gt; 2</p>")).toBe("1 <script> 2"); // decoded text is plain text, decoded once
  });
});

describe("eval spend cap", () => {
  it("clears a request only while it fits under $4 for the week", () => {
    expect(() => clearRequest(0)).not.toThrow();
    expect(() => clearRequest(3.9)).not.toThrow();
    expect(() => clearRequest(3.91)).toThrow(SpendCapReached);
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
    const ok = gatewayConfig({ ...env, GATEWAY_ID: "webwhen-dev" } as never, { case: "c1" });
    expect(ok).toMatchObject({
      gatewayId: "webwhen-dev",
      keys: { primary: "k", fallback: undefined },
      metadata: { env: "dev", lane: "phase2", run: "r", case: "c1" },
    });
  });

  it("a private run uses one key and keeps request bodies out of the gateway log", async () => {
    const env = { GATEWAY_ID: "webwhen-dev", ACCOUNT_ID: "a", GATEWAY_TOKEN: "t", GEMINI_PRIMARY: "paid", GEMINI_FALLBACK: "", EVAL_RUN_ID: "r", EVAL_PRIVATE: "1" };
    expect(() => gatewayConfig({ ...env, GEMINI_FALLBACK: "free" } as never, {})).toThrow(/one key, the paid one/);
    const priv = gatewayConfig(env as never, {});
    expect(priv).toMatchObject({ keys: { primary: "paid", fallback: undefined }, logPayload: false });
    expect(gatewayConfig({ ...env, EVAL_PRIVATE: undefined } as never, {}).logPayload).toBeUndefined();

    const sent: Headers[] = [];
    const guard: SpendGuard = { reserve: async () => 0.1, settle: async () => {} };
    const http: typeof fetch = async (input, init) => {
      sent.push(new Request(input, init).headers);
      return ok();
    };
    const capacity: RunCapacity = { primaryExhausted: false, quotaHits: 0 };
    await gatewayFetch(priv, guard, capacity, http, async () => {})(`${gatewayBase(priv)}/v1beta/models/m:generateContent`, { method: "POST", body: "{}" });
    await gatewayFetch(config, guard, capacity, http, async () => {})(url, { method: "POST", body: "{}" });
    expect(sent[0].get("cf-aig-collect-log-payload")).toBe("false");
    expect(sent[1].get("cf-aig-collect-log-payload")).toBeNull();
  });
});

describe("eval search proxy routing", () => {
  const base = "http://127.0.0.1:4321/";
  const capture = () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const http = (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return Response.json({ results: [] });
    }) as unknown as typeof fetch;
    return { sent, http };
  };

  it("sends each provider to its proxy route without the caller's credentials", async () => {
    const { sent, http } = capture();
    const f = searchProxy(base, http);
    await f("https://api.perplexity.ai/search", { method: "POST", headers: { authorization: "Bearer via-proxy" }, body: "{}" });
    await f("https://api.parallel.ai/v1beta/search", { method: "POST", headers: { "x-api-key": "via-proxy", "parallel-beta": "b" }, body: "{}" });
    await f("https://api.twitterapi.io/twitter/tweet/advanced_search?query=x", { headers: { "x-api-key": "via-proxy" } });
    expect(sent.map((s) => s.url)).toEqual([
      "http://127.0.0.1:4321/perplexity/search",
      "http://127.0.0.1:4321/parallel/v1beta/search",
      "http://127.0.0.1:4321/twitter/twitter/tweet/advanced_search?query=x",
    ]);
    for (const s of sent) {
      const h = new Headers(s.init.headers);
      expect(h.get("authorization")).toBeNull();
      expect(h.get("x-api-key")).toBeNull();
      expect(s.init.redirect).toBe("manual");
    }
    expect(new Headers(sent[1].init.headers).get("parallel-beta")).toBe("b");
  });

  it("refuses other hosts and any proxy that is not local", async () => {
    const { sent, http } = capture();
    await expect(searchProxy(base, http)("https://example.com/search")).rejects.toThrow(/refused/);
    await expect(searchProxy(base, http)("http://api.perplexity.ai/search")).rejects.toThrow(/refused/);
    for (const bad of [undefined, "", "https://proxy.example/", "http://10.0.0.1:80/"]) {
      await expect(searchProxy(bad, http)("https://api.perplexity.ai/search")).rejects.toThrow(/local search proxy/);
    }
    expect(sent).toHaveLength(0);
  });
});

describe("scripted web pages", () => {
  it("serves a scripted page first, then the text of the result that links to the URL, else nothing", () => {
    const web = {
      perplexity: [{ title: "Sale", url: "https://shop.test/sale", snippet: "40% off today." }],
      parallel: [{ title: "News", url: "https://news.test/a", excerpts: ["one", "two"] }],
      pages: { "https://shop.test/": "Home" },
    };
    expect(fakePage(web, "https://shop.test/")).toBe("Home");
    expect(fakePage(web, "https://shop.test/sale")).toBe("Sale\n40% off today.");
    expect(fakePage(web, "https://news.test/a")).toBe("News\none\ntwo");
    expect(fakePage(web, "https://other.test/")).toBeNull();
  });
});

describe("request worst case", () => {
  it("caps every request's output, reserves from the capped body, and settles the amount it reserved", async () => {
    const { f, reserved, settledHeld, bodies, settled } = harness();
    for (const asked of [100_000, undefined, 512]) {
      const generationConfig = asked === undefined ? undefined : { maxOutputTokens: asked };
      await f(url, { method: "POST", body: JSON.stringify({ contents: [], ...(generationConfig ? { generationConfig } : {}) }) });
    }
    await settled();
    expect(bodies.map((b) => JSON.parse(b).generationConfig.maxOutputTokens)).toEqual([MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS, 512]);
    expect(reserved).toEqual(bodies.map((b) => new TextEncoder().encode(b).byteLength));
    expect(settledHeld).toEqual([1.1, 2.1, 3.1]);
  });

  it("books at least the floor, and more for a large request", () => {
    expect(reserveFor(2_000)).toBe(0.1);
    expect(reserveFor(1_000_000)).toBeCloseTo(costOf(500_000, MAX_OUTPUT_TOKENS), 10);
    expect(() => clearRequest(3.8, reserveFor(1_000_000))).toThrow(SpendCapReached);
    expect(() => clearRequest(3.8, reserveFor(2_000))).not.toThrow();
  });
});

describe("search requests", () => {
  it("keeps the Twitter evidence format and reads just one page with the selected key", async () => {
    const requests: Request[] = [];
    const tweet = { text: "launch", author: { userName: "dev" }, url: "https://x.com/dev/status/1", likeCount: 8, retweetCount: 2, createdAt: "today" };
    const http: typeof fetch = async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ tweets: Array(11).fill(tweet), has_next_page: true, next_cursor: "next" });
    };
    const keys = { perplexity: "", parallel: "", twitter: "old", blipbird: " new " };
    const tools = new RunTools(keys, async (url) => ({ url }), undefined, http);
    const results = await tools.twitter("from:dev a & b");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://api.blipbird.com/twitter/tweet/advanced_search?query=from%3Adev+a+%26+b&queryType=Latest");
    expect(requests[0].headers.get("x-api-key")).toBe("new");
    expect(requests[0].redirect).toBe("manual");
    expect(results).toEqual(Array(10).fill({ text: "launch", author: "dev", url: tweet.url, likes: 8, retweets: 2, created_at: "today" }));
    expect(tools.evidence[0].text).toBe("@dev today\nlaunch");

    const legacy = new RunTools({ ...keys, blipbird: " " }, async (url) => ({ url }), undefined, http);
    await legacy.twitter("x");
    expect(new URL(requests[1].url).hostname).toBe("api.twitterapi.io");
    expect(requests[1].headers.get("x-api-key")).toBe("old");
  });

  it("refunds missing, refused and malformed Twitter searches without a second provider", async () => {
    let calls = 0;
    const http: typeof fetch = async () => ++calls === 1 ? new Response(null, { status: 429 }) : Response.json({});
    const keys = { perplexity: "", parallel: "", twitter: "" };
    const disabled = new RunTools(keys, async (url) => ({ url }), undefined, http);
    expect(await disabled.twitter("x")).toHaveProperty("error");
    expect(calls).toBe(0);
    const tools = new RunTools({ ...keys, blipbird: "new", twitter: "old" }, async (url) => ({ url }), undefined, http);
    expect(await tools.twitter("x")).toHaveProperty("error", expect.stringContaining("429"));
    expect(await tools.twitter("y")).toHaveProperty("error");
    expect(calls).toBe(2);
    expect(tools.budget.used).toBe(0);
  });

  it("never follow a redirect with the provider keys", async () => {
    const seen: RequestInit[] = [];
    const http: typeof fetch = async (_input, init) => {
      seen.push(init ?? {});
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } });
    };
    const tools = new RunTools({ perplexity: "k", parallel: "k", twitter: "k" }, async (url) => ({ url }), undefined, http);
    const r = await tools.perplexity("q");
    expect(seen[0].redirect).toBe("manual");
    expect(JSON.stringify(r)).toContain("302");
  });
});

describe("seeded notes", () => {
  it("are cut at a word boundary to fit the memory block", () => {
    const notes = Array.from({ length: 3000 }, (_, i) => `note${i}`).join(" ");
    const fit = fitTokens(notes, 1500);
    expect(Math.max(fit.length / 4, fit.split(/\s+/).length * 1.3)).toBeLessThanOrEqual(1500);
    expect(notes.startsWith(fit)).toBe(true);
    expect(notes[fit.length]).toBe(" ");
    expect(fitTokens("short notes", 1500)).toBe("short notes");
  });
});

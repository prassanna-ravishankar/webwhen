// Gemini through one pinned AI Gateway. Every model request goes through
// gatewayFetch, which:
// - refuses any URL outside https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/google-ai-studio/,
//   so a request can never reach Google directly or another gateway;
// - asks the spend guard before each request and reports each response's usage to it;
// - adds the gateway token and the cf-aig-metadata labels;
// - uses the primary key until it answers 429, then the fallback key for the
//   rest of the run, retrying the fallback with backoff (torale-agent/agent.py).
import { createGoogle } from "@ai-sdk/google";
import type { LanguageModel } from "ai";

export const DEFAULT_MODEL = "gemini-3.5-flash-lite";

export interface GatewayConfig {
  accountId: string;
  gatewayId: string;
  /** cf-aig-authorization token (AI Gateway Run). */
  token: string;
  /** Primary and fallback Gemini keys. */
  keys: { primary: string; fallback?: string };
  /** Flat labels for cf-aig-metadata, e.g. { env: "dev", lane: "phase2", arm: "A" }. */
  metadata: Record<string, string | number | boolean>;
}

/** Called before every model request (throw to refuse it) and after every response. */
export interface SpendGuard {
  before(): Promise<void>;
  after(usage: { model: string; inputTokens: number; outputTokens: number; logId: string | null }): Promise<void>;
}

export class GatewayRefused extends Error {}

// Fallback retries per status: [attempts, base delay ms].
const FALLBACK_RETRIES: Record<number, [number, number]> = { 429: [2, 4000], 503: [1, 1000] };

export function gatewayBase(c: Pick<GatewayConfig, "accountId" | "gatewayId">): string {
  return `https://gateway.ai.cloudflare.com/v1/${c.accountId}/${c.gatewayId}/google-ai-studio`;
}

export interface RunCapacity {
  primaryExhausted: boolean;
  quotaHits: number;
}

export function gatewayFetch(
  c: GatewayConfig,
  guard: SpendGuard,
  capacity: RunCapacity,
  http: typeof fetch = fetch,
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
): typeof fetch {
  const prefix = `${gatewayBase(c)}/`;
  const metadata = JSON.stringify(c.metadata);
  // Usage reports still being read. The next request waits for them, so the
  // guard always decides on every earlier response; a failed report fails closed.
  const pending = new Set<Promise<void>>();
  let reportError: unknown = null;
  return async (input, init) => {
    const req = new Request(input, init);
    if (!req.url.startsWith(prefix)) throw new GatewayRefused(`model request outside ${prefix}: refused`);
    const body = await req.arrayBuffer();
    const send = async (key: string) => {
      await Promise.all(pending);
      if (reportError) throw reportError;
      await guard.before();
      const headers = new Headers(req.headers);
      headers.delete("authorization");
      headers.set("x-goog-api-key", key);
      headers.set("cf-aig-authorization", `Bearer ${c.token}`);
      headers.set("cf-aig-metadata", metadata);
      const res = await http(req.url, { method: req.method, headers, body, signal: req.signal });
      if (res.ok) {
        const p = report(res)
          .catch((e) => {
            reportError = e;
          })
          .finally(() => pending.delete(p));
        pending.add(p);
      }
      return res;
    };
    const report = async (res: Response) => {
      // Usage is read from a copy, so the SDK still gets the whole stream.
      const text = await res.clone().text();
      const usage = lastUsage(text);
      await guard.after({
        model: usage.model ?? "unknown",
        inputTokens: usage.input,
        outputTokens: usage.output,
        logId: res.headers.get("cf-aig-log-id"),
      });
    };

    if (!capacity.primaryExhausted) {
      const res = await send(c.keys.primary);
      if (res.status !== 429 && res.status !== 503) return res;
      if (res.status === 429) capacity.quotaHits++;
      if (!c.keys.fallback) return res;
      if (res.status === 429) capacity.primaryExhausted = true;
      await res.body?.cancel();
    }
    if (!c.keys.fallback) return send(c.keys.primary);
    for (let retry = 0; ; retry++) {
      const res = await send(c.keys.fallback);
      const [retries, delay] = FALLBACK_RETRIES[res.status] ?? [0, 0];
      if (retry >= retries) return res;
      if (res.status === 429) capacity.quotaHits++;
      await res.body?.cancel();
      await sleep(delay * 2 ** retry * (0.5 + Math.random()));
    }
  };
}

/** Token usage from a Gemini response, JSON or SSE: the last usageMetadata seen. */
export function lastUsage(text: string): { input: number; output: number; model: string | null } {
  let input = 0;
  let output = 0;
  let model: string | null = null;
  const chunks = text.includes("data:") ? text.split(/\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)) : [text];
  for (const chunk of chunks) {
    try {
      const j = JSON.parse(chunk) as {
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
        modelVersion?: string;
      };
      if (j.usageMetadata) {
        input = j.usageMetadata.promptTokenCount ?? input;
        output = (j.usageMetadata.candidatesTokenCount ?? 0) + (j.usageMetadata.thoughtsTokenCount ?? 0);
      }
      model = j.modelVersion ?? model;
    } catch {
      // not JSON: ignore
    }
  }
  return { input, output, model };
}

export function gatewayModel(
  c: GatewayConfig,
  guard: SpendGuard,
  capacity: RunCapacity,
  modelId = DEFAULT_MODEL,
  http?: typeof fetch,
): LanguageModel {
  const google = createGoogle({
    baseURL: `${gatewayBase(c)}/v1beta`,
    // The real key is set per request by gatewayFetch; this placeholder only
    // satisfies the provider's check that a key exists.
    apiKey: "set-by-gateway-fetch",
    fetch: gatewayFetch(c, guard, capacity, http),
  });
  return google(modelId);
}

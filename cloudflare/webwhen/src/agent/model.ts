// Gemini through one pinned AI Gateway. Every model request goes through
// gatewayFetch, which:
// - refuses any URL outside https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/google-ai-studio/,
//   so a request can never reach Google directly or another gateway;
// - books a worst-case reserve with the spend guard before each request, and
//   replaces it with the real cost once the response's usage is read. A request
//   whose usage is never known keeps its reserve: the cap errs high, never low;
// - never follows a redirect (the keys would go with it);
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

export interface Usage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  logId: string | null;
}

/**
 * Spend accounting around every model request. reserve() runs before the
 * request is sent and books a worst-case amount (throw to refuse the request).
 * settle() replaces one reserve with what the request used; it is not called
 * when that is unknown, so the reserve stays booked.
 */
export interface SpendGuard {
  reserve(): Promise<void>;
  settle(usage: Usage): Promise<void>;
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
  return async (input, init) => {
    const req = new Request(input, init);
    if (!req.url.startsWith(prefix)) throw new GatewayRefused(`model request outside ${prefix}: refused`);
    const body = await req.arrayBuffer();
    const send = async (key: string) => {
      await guard.reserve();
      const headers = new Headers(req.headers);
      headers.delete("authorization");
      headers.set("x-goog-api-key", key);
      headers.set("cf-aig-authorization", `Bearer ${c.token}`);
      headers.set("cf-aig-metadata", metadata);
      const res = await http(req.url, { method: req.method, headers, body, signal: req.signal, redirect: "manual" });
      const logId = res.headers.get("cf-aig-log-id");
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        throw new GatewayRefused(`the gateway answered ${res.status}: redirects are not followed`);
      }
      if (!res.ok) {
        // Gemini bills no tokens for an error answer.
        await guard.settle({ model: "none", inputTokens: 0, outputTokens: 0, logId });
        return res;
      }
      // Usage is read from a copy, so the SDK still gets the whole stream. If
      // it cannot be read, the reserve stays booked.
      res
        .clone()
        .text()
        .then((text) => {
          const u = lastUsage(text);
          return guard.settle({ model: u.model ?? "unknown", inputTokens: u.input, outputTokens: u.output, logId });
        })
        .catch(() => {});
      return res;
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

/** Token usage from a Gemini response, JSON or SSE: the last usageMetadata seen. Throws if there is none. */
export function lastUsage(text: string): { input: number; output: number; model: string | null } {
  let input = 0;
  let output = 0;
  let model: string | null = null;
  let seen = false;
  const body = text.trim();
  const chunks = body.startsWith("data:") ? body.split(/\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)) : [body];
  for (const chunk of chunks) {
    try {
      const j = JSON.parse(chunk) as {
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
        modelVersion?: string;
      };
      if (j.usageMetadata) {
        seen = true;
        input = j.usageMetadata.promptTokenCount ?? input;
        output = (j.usageMetadata.candidatesTokenCount ?? 0) + (j.usageMetadata.thoughtsTokenCount ?? 0);
      }
      model = j.modelVersion ?? model;
    } catch {
      // not JSON: ignore
    }
  }
  if (!seen) throw new Error("no usageMetadata in the response");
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

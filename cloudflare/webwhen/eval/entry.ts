// Eval Worker: the watch judge against real Gemini, only through the
// webwhen-dev AI Gateway, with every request cleared by the spend ledger first.
// Runs locally under vitest (eval/vitest.config.ts), started by eval/run.py,
// which supplies the keys through the environment of that process only.
import { DurableObject } from "cloudflare:workers";

import { WatchJudge, type JudgeRuntime } from "../src/agent/judge";
import { gatewayModel, type GatewayConfig, type SpendGuard } from "../src/agent/model";
import { plainFetcher, type FetchResult } from "../src/agent/tools";

/** The only gateway eval traffic may use. A config naming another is refused. */
export const EVAL_GATEWAY = "webwhen-dev";
/** The harness's own weekly cap, below the gateway's $5. */
export const WEEKLY_CAP_USD = 4;
/** Conservative prices (USD per million tokens), above Gemini flash-lite's, so the ledger errs high. */
export const PRICE_PER_M = { input: 0.5, output: 3.0 };
/**
 * Booked for each request before it is sent, and replaced by its cost once its
 * usage is known. A request at the 128k per-request input limit with a few
 * thousand output tokens costs about $0.08 at PRICE_PER_M.
 */
export const RESERVE_USD = 0.1;

export interface EvalEnv {
  JUDGE: DurableObjectNamespace<EvalJudge>;
  LEDGER: DurableObjectNamespace<SpendLedger>;
  ACCOUNT_ID: string;
  GATEWAY_ID: string;
  GATEWAY_TOKEN: string;
  GEMINI_PRIMARY: string;
  GEMINI_FALLBACK: string;
  /** run.py's search proxy (record and replay, its own weekly cap); it holds the search keys. */
  SEARCH_PROXY: string;
  /** Spend already counted this UTC week (max of the ledger file and the gateway logs), from run.py. */
  WEEK_SPENT_USD: string;
  EVAL_RUN_ID: string;
  MODEL_ID: string;
  /** Suite options as JSON, from run.py --plan. */
  EVAL_PLAN: string;
  /** cases.yaml as JSON, from run.py. */
  EVAL_CASES: string;
}

export interface EvalPlan {
  arms?: ("A" | "B")[];
  repeats?: number;
  only?: string[];
  /** Arm B compaction threshold for this run (tokens). */
  compactAfter?: number;
  /** Log each step's session messages (synthetic cases only) for reading a transcript. */
  trace?: boolean;
}

export function plan(env: EvalEnv): EvalPlan {
  return JSON.parse(env.EVAL_PLAN || "{}") as EvalPlan;
}

export function costOf(inputTokens: number, outputTokens: number): number {
  return (inputTokens * PRICE_PER_M.input + outputTokens * PRICE_PER_M.output) / 1_000_000;
}

export class SpendCapReached extends Error {}

/** The week's spend as run.py passed it; anything unreadable refuses every request. */
export function startSpend(raw: string | undefined): number {
  const spent = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(spent) || spent < 0) throw new SpendCapReached("WEEK_SPENT_USD is not a number: refusing all requests");
  return spent;
}

/** Throws unless one more reserve fits under the weekly cap. */
export function clearRequest(spent: number): void {
  if (spent + RESERVE_USD > WEEKLY_CAP_USD) {
    throw new SpendCapReached(`weekly eval cap: $${spent.toFixed(4)} spent of $${WEEKLY_CAP_USD}`);
  }
}

interface LedgerState {
  /** This week's spend, open reserves included. */
  spent: number;
  requests: number;
  /** Reserves booked and not yet settled. */
  open: number;
}

/**
 * One ledger per eval process: this week's spend. Every request books a
 * reserve before it is sent, so nothing is ever unbooked, even when a usage
 * report arrives late or never. Kept in the object's storage, so an eviction
 * cannot reset it.
 */
export class SpendLedger extends DurableObject<EvalEnv> {
  private async total(): Promise<LedgerState> {
    const kept = await this.ctx.storage.get<LedgerState>("ledger");
    if (kept) return kept;
    return { spent: startSpend(this.env.WEEK_SPENT_USD), requests: 0, open: 0 };
  }

  private async save(next: LedgerState, detail: Record<string, unknown>): Promise<void> {
    await this.ctx.storage.put("ledger", next);
    // run.py reads these lines and keeps the ledger file.
    console.log(`EVAL_SPEND ${JSON.stringify({ ...next, ...detail })}`);
  }

  async reserve(): Promise<void> {
    const t = await this.total();
    clearRequest(t.spent);
    await this.save({ spent: t.spent + RESERVE_USD, requests: t.requests + 1, open: t.open + 1 }, { reserved: RESERVE_USD });
  }

  async settle(inputTokens: number, outputTokens: number): Promise<void> {
    const t = await this.total();
    if (t.open < 1) throw new Error("settle without a reserve");
    const cost = costOf(inputTokens, outputTokens);
    await this.save({ spent: t.spent - RESERVE_USD + cost, requests: t.requests, open: t.open - 1 }, { inputTokens, outputTokens, cost });
  }

  async status(): Promise<LedgerState> {
    return this.total();
  }
}

export function ledgerGuard(env: EvalEnv): SpendGuard {
  const ledger = env.LEDGER.get(env.LEDGER.idFromName("week"));
  return {
    reserve: () => ledger.reserve(),
    settle: (u) => ledger.settle(u.inputTokens, u.outputTokens),
  };
}

export function gatewayConfig(env: EvalEnv, metadata: GatewayConfig["metadata"]): GatewayConfig {
  if (env.GATEWAY_ID !== EVAL_GATEWAY) throw new Error(`eval traffic may only use ${EVAL_GATEWAY}, got ${env.GATEWAY_ID}`);
  return {
    accountId: env.ACCOUNT_ID,
    gatewayId: EVAL_GATEWAY,
    token: env.GATEWAY_TOKEN,
    keys: { primary: env.GEMINI_PRIMARY, fallback: env.GEMINI_FALLBACK || undefined },
    metadata: { env: "dev", lane: "phase2", run: env.EVAL_RUN_ID, ...metadata },
  };
}

/** Scripted web results for one call, by tool: used by the stale-state cases. */
export interface FakeWeb {
  perplexity?: { title: string; url: string; snippet: string; date?: string }[];
  parallel?: { title: string; url: string; excerpts: string[] }[];
  pages?: Record<string, string>;
}

export class EvalJudge extends WatchJudge<Cloudflare.Env> {
  private web: FakeWeb | null = null;
  private case = "";

  private get e(): EvalEnv {
    return this.env as unknown as EvalEnv;
  }

  protected compactAfterTokens(): number {
    return plan(this.e).compactAfter ?? super.compactAfterTokens();
  }

  protected runtime(): JudgeRuntime {
    const env = this.e;
    const guard = ledgerGuard(env);
    const config = gatewayConfig(env, { arm: this.arm, case: this.case.slice(0, 60) });
    const rt: JudgeRuntime = {
      model: (capacity) => gatewayModel(config, guard, capacity, env.MODEL_ID),
      // The proxy adds the real keys; the worker never holds them.
      keys: { perplexity: "via-proxy", parallel: "via-proxy", twitter: "via-proxy" },
      fetcher: plainFetcher(),
      http: searchProxy(env.SEARCH_PROXY),
    };
    if (this.web) {
      const web = this.web;
      rt.http = async (input, init) => fakeProvider(web, new Request(input, init));
      rt.fetcher = async (url): Promise<FetchResult> => {
        const content = fakePage(web, url);
        return content === null ? { url, error: "HTTP 404" } : { url, content, content_length: content.length, truncated: false };
      };
    }
    return rt;
  }

  /** Set the case label and, for scripted cases, the web this run sees. */
  async prepare(caseName: string, web: FakeWeb | null): Promise<void> {
    this.case = caseName;
    this.web = web;
  }

  async evalJudge(state: Parameters<WatchJudge["judge"]>[0]) {
    return this.judge(state);
  }

  async seedNotes(notes: string): Promise<void> {
    return this.seed(notes);
  }

  async transcript(): Promise<unknown[]> {
    return this.messages;
  }

  async sessionStats(): Promise<{ messages: number; bytes: number; compactions: number }> {
    const rows = this.messages;
    return {
      messages: rows.length,
      bytes: JSON.stringify(rows).length,
      compactions: rows.filter((m) => m.id.startsWith("compaction_")).length,
    };
  }
}

const SEARCH_ORIGINS: Record<string, string> = {
  "api.perplexity.ai": "perplexity",
  "api.parallel.ai": "parallel",
  "api.twitterapi.io": "twitter",
};

/** Sends a search provider request to run.py's proxy instead; anything else is refused. */
export function searchProxy(base: string | undefined, http: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const name = SEARCH_ORIGINS[url.host];
    if (!base || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(base)) throw new Error("search requests need run.py's local search proxy");
    if (url.protocol !== "https:" || !name) throw new Error(`search request to ${url.host} refused`);
    const headers = new Headers(req.headers);
    for (const h of ["authorization", "x-api-key"]) headers.delete(h);
    const body = req.method === "GET" ? undefined : await req.arrayBuffer();
    return http(`${base}${name}${url.pathname}${url.search}`, { method: req.method, headers, body, signal: req.signal, redirect: "manual" });
  };
}

/** A scripted page, or else the text of the search result that links to it: a result's own page agrees with it. */
export function fakePage(web: FakeWeb, url: string): string | null {
  if (web.pages?.[url] !== undefined) return web.pages[url];
  const hit = web.perplexity?.find((r) => r.url === url);
  if (hit) return `${hit.title}\n${hit.snippet}`;
  const par = web.parallel?.find((r) => r.url === url);
  return par ? `${par.title}\n${par.excerpts.join("\n")}` : null;
}

function fakeProvider(web: FakeWeb, req: Request): Response {
  const host = new URL(req.url).host;
  if (host === "api.perplexity.ai") return Response.json({ results: web.perplexity ?? [] });
  if (host === "api.parallel.ai") return Response.json({ results: web.parallel ?? [] });
  return Response.json({ tweets: [] });
}

export default {
  async fetch(): Promise<Response> {
    return new Response("webwhen eval worker", { status: 404 });
  },
};

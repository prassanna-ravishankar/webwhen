// The watch agent's web tools: a port of torale-agent/tools.py (search and
// fetch; mem0 is gone). Provider failures come back to the model as
// { error } and cost one tool call, not the run. Every result with a body is
// kept as evidence for the budget salvage.
import { tool, type ToolSet } from "ai";
import { z } from "zod";

import { isToolError, SearchBudget, type ToolError } from "./budget";

export const PARALLEL_MAX_RESULTS = 10;
export const PARALLEL_MAX_CHARS = 5000;
export const PARALLEL_MAX_EXCERPTS = 2;
export const PARALLEL_BETA = "search-extract-2025-10-10";
export const TWITTER_MAX_RESULTS = 10;
export const FETCH_MAX_CHARS = 5000;
export const FETCH_TIMEOUT_MS = 15_000;
const SEARCH_TIMEOUT_MS = 30_000;

export interface Evidence {
  tool: string;
  url: string;
  text: string;
}

export interface ToolKeys {
  perplexity: string;
  parallel: string;
  twitter: string;
  blipbird?: string;
}

export interface FetchResult {
  url: string;
  content?: string;
  content_length?: number;
  truncated?: boolean;
  error?: string;
}

/** Fetches a page as text. Browser Run implements it in production; tests fake it. */
export type Fetcher = (url: string) => Promise<FetchResult>;

/** Everything one run's tools share. */
export class RunTools {
  readonly evidence: Evidence[] = [];
  readonly budget: SearchBudget;
  readonly calls: { tool: string; detail: string }[] = [];

  constructor(
    private readonly keys: ToolKeys,
    private readonly fetcher: Fetcher,
    budget = new SearchBudget(),
    private readonly http: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.budget = budget;
  }

  private record(tool: string, url: string, heading: string | null, body: string | null | undefined, ...meta: string[]) {
    if (!url || !body?.trim()) return;
    const text = [heading ?? "", ...meta, body.trim()].filter(Boolean).join("\n").trim();
    this.evidence.push({ tool, url, text });
  }

  private async json(provider: string, req: Request): Promise<unknown | ToolError> {
    let res: Response;
    try {
      // The provider keys travel in headers: never follow a redirect with them.
      res = await this.http(req, { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS), redirect: "manual" });
    } catch (e) {
      return providerError(provider, e instanceof Error ? e.name : "network error");
    }
    if (!res.ok) {
      await res.body?.cancel();
      return providerError(provider, `HTTP ${res.status}`);
    }
    try {
      return await res.json();
    } catch {
      return unreadable(provider.split(" ")[0]);
    }
  }

  perplexity(query: string) {
    return this.budget.spend(async () => {
      const body = await this.json(
        "Perplexity search",
        new Request("https://api.perplexity.ai/search", {
          method: "POST",
          headers: { authorization: `Bearer ${this.keys.perplexity}`, "content-type": "application/json" },
          body: JSON.stringify({ query }),
        }),
      );
      if (isToolError(body)) return body;
      const results = (body as { results?: unknown }).results;
      if (!Array.isArray(results)) return unreadable("Perplexity");
      const out = results.map((r: Record<string, unknown>) => ({
        title: String(r.title ?? ""),
        url: String(r.url ?? ""),
        snippet: String(r.snippet ?? ""),
        date: (r.date as string | null) ?? null,
        last_updated: (r.last_updated as string | null) ?? null,
      }));
      for (const r of out) {
        this.record(
          "perplexity_search",
          r.url,
          r.title,
          r.snippet,
          ...(r.date ? [`Published: ${r.date}`] : []),
          ...(r.last_updated ? [`Updated: ${r.last_updated}`] : []),
        );
      }
      return out;
    });
  }

  parallel(query: string) {
    return this.budget.spend(async () => {
      const body = await this.json(
        "Parallel search",
        new Request("https://api.parallel.ai/v1beta/search", {
          method: "POST",
          headers: { "x-api-key": this.keys.parallel, "parallel-beta": PARALLEL_BETA, "content-type": "application/json" },
          body: JSON.stringify({
            objective: query,
            search_queries: [query],
            max_results: PARALLEL_MAX_RESULTS,
            max_chars_per_result: PARALLEL_MAX_CHARS,
          }),
        }),
      );
      if (isToolError(body)) return body;
      const results = (body as { results?: unknown }).results ?? [];
      if (!Array.isArray(results)) return unreadable("Parallel");
      const out = results.map((r: Record<string, unknown>) => ({
        title: String(r.title || r.url || ""),
        url: String(r.url ?? ""),
        excerpts: Array.isArray(r.excerpts) ? (r.excerpts as string[]).slice(0, PARALLEL_MAX_EXCERPTS) : [],
      }));
      for (const r of out) this.record("parallel_search", r.url, r.title, r.excerpts.join("\n"));
      return out;
    });
  }

  twitter(query: string) {
    return this.budget.spend(async () => {
      const blipbird = this.keys.blipbird?.trim();
      const key = blipbird || this.keys.twitter;
      if (!key) return providerError("Twitter search", "not configured");
      const origin = blipbird ? "https://api.blipbird.com" : "https://api.twitterapi.io";
      const url = new URL("/twitter/tweet/advanced_search", origin);
      url.searchParams.set("query", query);
      url.searchParams.set("queryType", "Latest");
      const body = await this.json("Twitter search", new Request(url, { headers: { "x-api-key": key } }));
      if (isToolError(body)) return body;
      const tweets = (body as { tweets?: unknown })?.tweets;
      if (!Array.isArray(tweets)) return unreadable("Twitter");
      const out = tweets.slice(0, TWITTER_MAX_RESULTS).map((t: Record<string, unknown>) => ({
        text: String(t.text ?? ""),
        author: String((t.author as { userName?: string } | undefined)?.userName ?? ""),
        url: String(t.url ?? ""),
        likes: Number(t.likeCount ?? 0),
        retweets: Number(t.retweetCount ?? 0),
        created_at: String(t.createdAt ?? ""),
      }));
      for (const r of out) this.record("twitter_search", r.url, `@${r.author} ${r.created_at}`, r.text);
      return out;
    });
  }

  async fetchUrl(url: string): Promise<FetchResult> {
    let result: FetchResult;
    try {
      result = await this.fetcher(url);
    } catch (e) {
      return { url, error: e instanceof Error ? e.message : String(e) };
    }
    if (result.content && !result.error) this.record("fetch_url", result.url, null, result.content);
    return result;
  }

  /** The tool set the model sees. */
  toolSet(): ToolSet {
    const log = (name: string, detail: string) => this.calls.push({ tool: name, detail });
    const query = z.object({ query: z.string() });
    return {
      perplexity_search: tool({
        description:
          "Search the web using Perplexity for current information. Include the current year in queries for time-sensitive topics.",
        inputSchema: query,
        execute: async ({ query }) => (log("perplexity_search", query), this.perplexity(query)),
      }),
      parallel_search: tool({
        description:
          "Search the web using Parallel for current information. Returns structured results with URLs, titles, and content excerpts. Often finds different authoritative sources than Perplexity.",
        inputSchema: query,
        execute: async ({ query }) => (log("parallel_search", query), this.parallel(query)),
      }),
      twitter_search: tool({
        description:
          "Search Twitter/X for recent tweets. Best for real-time public reactions, social sentiment, and announcements posted on Twitter. Uses Twitter's advanced search syntax (e.g. 'from:user', 'min_faves:10').",
        inputSchema: query,
        execute: async ({ query }) => (log("twitter_search", query), this.twitter(query)),
      }),
      fetch_url: tool({
        description:
          "Fetch a URL directly and extract its content as markdown. Uses a headless browser, so JS-rendered pages work. Useful when search snippets are stale or you need to check the source.",
        inputSchema: z.object({ url: z.string() }),
        execute: async ({ url }) => (log("fetch_url", url), this.fetchUrl(url)),
      }),
    };
  }
}

function providerError(provider: string, detail: string): ToolError {
  return { error: `${provider} is unavailable (${detail}). Use another search tool.` };
}

function unreadable(provider: string): ToolError {
  return { error: `${provider} returned an answer webwhen could not read. Try another tool.` };
}

/**
 * A plain HTTP fetcher: the page's text with scripts and styles removed.
 * Used where Browser Run is not bound (local evals). It does not run JS.
 * Private addresses are refused by the global_fetch_strictly_public flag.
 */
export function plainFetcher(http: typeof fetch = fetch): Fetcher {
  return async (url) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { url, error: "URL blocked: not a valid URL" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return { url, error: "URL blocked: private or internal address" };
    let res: Response;
    try {
      res = await http(parsed, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "follow" });
    } catch (e) {
      return { url, error: e instanceof Error && e.name === "TimeoutError" ? "Fetch timed out" : String(e) };
    }
    if (!res.ok) {
      await res.body?.cancel();
      return { url, error: `HTTP ${res.status}` };
    }
    const full = htmlToText(await res.text());
    return {
      url,
      content: full.slice(0, FETCH_MAX_CHARS),
      content_length: full.length,
      truncated: full.length > FETCH_MAX_CHARS,
    };
  };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

/** Applies a removal until the text stops changing, so a removal cannot leave a new match behind. */
function stripAll(text: string, re: RegExp, by = ""): string {
  for (let prev = ""; prev !== text; ) {
    prev = text;
    text = text.replace(re, by);
  }
  return text;
}

/** Page text for the model (never rendered as HTML). Entities are decoded last, once, so decoded text is never re-parsed. */
export function htmlToText(html: string): string {
  let text = stripAll(html, /<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1\s*>/gi);
  text = stripAll(text, /<!--[\s\S]*?-->/g);
  text = text.replace(/<\/?(p|div|section|article|li|ul|ol|tr|h[1-6]|br|header|footer|main|table)\b[^>]*>/gi, "\n");
  text = stripAll(text, /<[^>]*>/g);
  return text
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) => ENTITIES[e])
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

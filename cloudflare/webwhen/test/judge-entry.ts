// Test plumbing for the watch judge: a scripted model that records what it was
// sent, and fake search providers. Synthetic data only.
import type { LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";

import type { RunState } from "../src/agent/prompt";
import { WatchJudge, type JudgeResult, type JudgeRuntime } from "../src/agent/judge";
import type { FetchResult } from "../src/agent/tools";

/** One scripted model step: tool calls (in parallel), or text. */
export type ModelStep =
  | { calls: { name: string; input: Record<string, unknown> }[]; inputTokens?: number }
  | { text: string; inputTokens?: number };

export interface SeenCall {
  system: string;
  messages: unknown[];
  tools: string[];
}

export interface ProviderHit {
  url: string;
  body: string;
}

let callSeq = 0;

export class TestJudge extends WatchJudge {
  steps: ModelStep[] = [];
  seen: SeenCall[] = [];
  hits: ProviderHit[] = [];
  /** Status per provider host; 200 if absent. */
  statuses: Record<string, number> = {};
  /** Result shape for the storage simulation: results per search, characters per snippet. */
  shape = { results: 1, chars: 1000 };
  keepRuns: number | null | undefined = undefined;
  /** When the script runs out, loop this instead of answering "no script left". */
  loop: ModelStep[] | null = null;
  private loopAt = 0;

  /** Read once at start (configureSession), so it comes from the name: "B:sim-..." compacts at 3000 tokens. */
  protected compactAfterTokens(): number {
    return this.name.startsWith("B:sim-") ? 3000 : super.compactAfterTokens();
  }

  protected retainRuns(): number | null {
    return this.keepRuns === undefined ? super.retainRuns() : this.keepRuns;
  }

  protected runtime(): JudgeRuntime {
    return {
      model: () => this.mockModel(),
      keys: { perplexity: "pk-test", parallel: "pa-test", twitter: "tw-test" },
      fetcher: async (url: string): Promise<FetchResult> => ({ url, content: `page text of ${url}`, content_length: 20, truncated: false }),
      http: async (input, init) => this.fakeProvider(new Request(input, init)),
    };
  }

  private async fakeProvider(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.hits.push({ url: req.url, body: req.method === "POST" ? await req.text() : "" });
    const status = this.statuses[url.host] ?? 200;
    if (status !== 200) return new Response("down", { status });
    const n = this.hits.length;
    if (url.host === "api.perplexity.ai")
      return Response.json({
        results: Array.from({ length: this.shape.results }, (_, i) => ({
          title: `P${n}.${i}`,
          url: `https://example.test/p${n}${i ? `-${i}` : ""}`,
          snippet: "x".repeat(this.shape.chars),
          date: "2026-01-01",
        })),
      });
    if (url.host === "api.parallel.ai")
      return Response.json({ results: [{ title: `Q${n}`, url: `https://example.test/q${n}`, excerpts: ["a".repeat(800), "b", "c"] }] });
    return Response.json({ tweets: [{ text: "t", author: { userName: "someone" }, url: `https://example.test/t${n}`, likeCount: 1, retweetCount: 0, createdAt: "now" }] });
  }

  /** Records the call and takes the next scripted step. */
  private nextStep(options: { prompt: { role: string; content: unknown }[]; tools?: unknown }) {
    const system = options.prompt
      .filter((m) => m.role === "system")
      .map((m) => m.content as string)
      .join("\n");
    this.seen.push({
      system,
      messages: JSON.parse(JSON.stringify(options.prompt.filter((m) => m.role !== "system"))),
      tools: ((options.tools ?? []) as { name: string }[]).map((t) => t.name).sort(),
    });
    const step = this.steps.shift() ?? (this.loop ? this.loop[this.loopAt++ % this.loop.length] : { text: "no script left" });
    const usage = {
      inputTokens: { total: step.inputTokens ?? 100, noCache: step.inputTokens ?? 100, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    };
    return { step, usage };
  }

  private mockModel(): LanguageModel {
    return new MockLanguageModelV4({
      provider: "mock",
      modelId: "scripted",
      // generateText: the salvage request (it has tools) takes the next
      // scripted step; a compaction summary (no tools) gets a fixed summary.
      doGenerate: async (options) => {
        if (!options.tools?.length) {
          return {
            content: [{ type: "text", text: `Summary of earlier runs. ${"s".repeat(1500)}` }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 400, text: 400, reasoning: 0 },
            },
            warnings: [],
          };
        }
        const { step, usage } = this.nextStep(options);
        const content =
          "calls" in step
            ? step.calls.map((c) => ({ type: "tool-call" as const, toolCallId: `call_${++callSeq}`, toolName: c.name, input: JSON.stringify(c.input) }))
            : [{ type: "text" as const, text: step.text }];
        const finishReason = "calls" in step ? { unified: "tool-calls" as const, raw: "tool_calls" } : { unified: "stop" as const, raw: "stop" };
        return { content, finishReason, usage, warnings: [] };
      },
      doStream: async (options) => {
        const { step, usage } = this.nextStep(options);
        const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
        if ("calls" in step) {
          for (const c of step.calls) {
            parts.push({ type: "tool-call", toolCallId: `call_${++callSeq}`, toolName: c.name, input: JSON.stringify(c.input) });
          }
          parts.push({ type: "finish", usage, finishReason: { unified: "tool-calls", raw: "tool_calls" } });
        } else {
          parts.push({ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: step.text }, { type: "text-end", id: "t" });
          parts.push({ type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } });
        }
        return {
          stream: new ReadableStream({
            start(c) {
              for (const p of parts) c.enqueue(p as never);
              c.close();
            },
          }),
        };
      },
    });
  }

  // ---- RPC for tests ----
  async script(steps: ModelStep[], statuses: Record<string, number> = {}): Promise<void> {
    this.steps = steps;
    this.seen = [];
    this.hits = [];
    this.statuses = statuses;
  }
  async seedNotes(notes: string): Promise<void> {
    return this.seed(notes);
  }
  async check(state: RunState): Promise<JudgeResult> {
    return this.judge(state);
  }
  async seenCalls(): Promise<SeenCall[]> {
    return this.seen;
  }
  async providerHits(): Promise<ProviderHit[]> {
    return this.hits;
  }
  async memory(): Promise<string | null> {
    return this.context.getBlock("memory")?.content ?? null;
  }
  async messageCount(): Promise<number> {
    return this.messages.length;
  }
  async simulate(o: { shape: { results: number; chars: number }; keepRuns: number | null; loop: ModelStep[] }) {
    this.shape = o.shape;
    this.keepRuns = o.keepRuns;
    this.loop = o.loop;
    this.steps = [];
  }
  /** One run, keeping no test history (the simulation makes thousands). */
  async simRun(state: RunState): Promise<{ notified: boolean }> {
    this.seen = [];
    this.hits = [];
    const r = await this.judge(state);
    return { notified: r.verdict.notification != null };
  }
  async storageStats(): Promise<{ dbBytes: number; rows: number; rowBytes: number; compactions: number; visible: number }> {
    const rows = await this.session.getHistoryRowStats();
    return {
      dbBytes: this.ctx.storage.sql.databaseSize,
      rows: rows.length,
      rowBytes: rows.reduce((n, r) => n + r.bytes, 0),
      compactions: (await this.session.getCompactions()).length,
      visible: this.messages.length,
    };
  }
}

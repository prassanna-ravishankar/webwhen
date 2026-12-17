// The watch agent's judgement, on Think: one run reads the watch's state,
// searches, and returns a verdict. Judge only: no delivery, no scheduling.
//
// Each run starts a fresh session; the watch's notes live in the "memory"
// context block (about 1.5k tokens), written with set_context. (Phase 2 chose
// this over one continuous compacted session per watch.)
import { Think } from "@cloudflare/think";
import type { StepConfig, StepContext, TurnConfig, TurnContext } from "@cloudflare/think";
import type { ContextConfig } from "agents/context";
import { generateText, hasToolCall, stepCountIs, tool, type LanguageModel, type ModelMessage, type ToolSet } from "ai";

import { limitReached, RunUsage, trimSeenResults } from "./budget";
import type { RunCapacity } from "./model";
import { defuse, runInput, SALVAGE_PROMPT, systemPrompt, type RunState } from "./prompt";
import { checkSalvaged, evidenceDigest, type Outcome } from "./salvage";
import { RunTools, type Fetcher, type ToolKeys } from "./tools";
import { normalize, verdictSchema, type ActivityStep, type Verdict } from "./verdict";

export const MEMORY_MAX_TOKENS = 1_500;
// Storage key: the watch's agent_notes have been offered to the memory block.
const NOTES_SEEDED = "agent_notes_seeded";

/**
 * `text` cut at a word boundary so the agents SDK's estimate (the larger of
 * chars/4 and words*1.3, which setBlock enforces) stays within `max`.
 */
export function fitTokens(text: string, max: number): string {
  const estimate = (t: string) => Math.ceil(Math.max(t.length / 4, t.split(/\s+/).filter(Boolean).length * 1.3));
  let out = text;
  while (estimate(out) > max) {
    const cut = out.slice(0, Math.floor(out.length * 0.9));
    out = cut.slice(0, Math.max(0, cut.lastIndexOf(" "))) || cut;
  }
  return out;
}

// Salvage limits, as torale-agent/salvage.py SALVAGE_USAGE_LIMITS.
const SALVAGE_MAX_REQUESTS = 4;
const SALVAGE_MAX_TOTAL_TOKENS = 120_000;
const CAPABILITY_HEADING = "You are running inside a Think agent.";

const WEB_TOOLS = ["perplexity_search", "parallel_search", "twitter_search", "fetch_url"];

export interface JudgeResult {
  verdict: Verdict;
  /** Set when the run hit a limit and was answered from its evidence. */
  salvage: { outcome: Outcome; limit: string } | null;
  activity: ActivityStep[];
  usage: {
    requests: number;
    toolCalls: number;
    inputTokens: number;
    outputTokens: number;
    searches: number;
    quotaHits: number;
  };
}

/** What one run needs from outside: the model and the tools' keys. */
export interface JudgeRuntime {
  model(capacity: RunCapacity): LanguageModel;
  keys: ToolKeys;
  fetcher: Fetcher;
  /** HTTP for the search providers (default: global fetch). */
  http?: typeof fetch;
}

interface Run {
  tools: RunTools;
  usage: RunUsage;
  /** The limit that ended the turn, if one did. */
  limit: string | null;
  capacity: RunCapacity;
  model: LanguageModel;
  verdict: Verdict | null;
  /** The turn's system prompt without Think's generic capability paragraph. */
  system: string;
}

export abstract class WatchJudge<E extends Cloudflare.Env = Cloudflare.Env> extends Think<E> {
  private run: Run | null = null;

  /** The model and tool keys for a run. Production reads env; tests fake them. */
  protected abstract runtime(): JudgeRuntime;

  getSystemPrompt(): string {
    return systemPrompt();
  }

  getModel(): LanguageModel {
    if (!this.run) throw new Error("no run in progress");
    return this.run.model;
  }

  configureContext(): ContextConfig[] {
    return [
      {
        label: "memory",
        description:
          "Your notes for this watch: sources, search tactics, timing patterns. Never findings, status or dates. Rewrite to keep it short.",
        maxTokens: MEMORY_MAX_TOKENS,
      },
    ];
  }

  getTools(): ToolSet {
    if (!this.run) return {};
    const run = this.run;
    return {
      ...run.tools.toolSet(),
      final_result: tool({
        description: "Return your decision for this run. Call it once, at the end.",
        inputSchema: verdictSchema,
        execute: async (v) => {
          run.verdict = normalize(v);
          return "Recorded.";
        },
      }),
    };
  }

  beforeTurn(ctx: TurnContext): TurnConfig {
    const run = this.run!;
    run.system = ctx.system.split(`\n\n${CAPABILITY_HEADING}`)[0];
    return {
      activeTools: [...WEB_TOOLS, "set_context", "final_result"],
      toolChoice: "auto",
      maxSteps: 40,
      maxRetries: 0, // gatewayFetch owns retries
      stopWhen: [
        hasToolCall("final_result"),
        ({ steps }) => {
          run.limit ??= limitReached(steps);
          return run.limit !== null;
        },
      ],
      providerOptions: { google: { thinkingConfig: { thinkingLevel: "minimal" } } },
    };
  }

  beforeStep(ctx: { messages: ModelMessage[] }): StepConfig {
    const run = this.run!;
    const note = run.tools.budget.note();
    return {
      instructions: note ? `${run.system}\n\n${note}` : run.system,
      messages: trimSeenResults(ctx.messages),
    };
  }

  onStepFinish(step: StepContext): void {
    this.run?.usage.record(step);
  }

  /**
   * Seed notes kept from before the move (the watch's mem0 notes, section 5)
   * into the memory block, cut at a word boundary to fit MEMORY_MAX_TOKENS.
   */
  async seed(notes: string): Promise<void> {
    await this.context.setBlock("memory", fitTokens(notes, MEMORY_MAX_TOKENS));
  }

  /**
   * The salvage request (torale-agent/salvage.py): outside the session, with no
   * history and no tools but final_result, from the run's input and evidence.
   * A failed request throws; it is not an answer.
   */
  private async salvageAnswer(run: Run, input: string, digest: string, signal?: AbortSignal): Promise<Verdict | null> {
    let answer: Verdict | null = null;
    let tokens = 0;
    await generateText({
      model: run.model,
      system: `${run.system}\n\n${SALVAGE_PROMPT}`,
      prompt: `${input}\n\n<gathered-evidence>\n${defuse(digest)}\n</gathered-evidence>`,
      tools: {
        final_result: tool({
          description: "Return your decision for this run.",
          inputSchema: verdictSchema,
          execute: async (v) => {
            answer = normalize(v);
            return "Recorded.";
          },
        }),
      },
      toolChoice: { type: "tool", toolName: "final_result" },
      stopWhen: [hasToolCall("final_result"), stepCountIs(SALVAGE_MAX_REQUESTS), () => tokens > SALVAGE_MAX_TOTAL_TOKENS],
      maxRetries: 0,
      abortSignal: signal,
      providerOptions: { google: { thinkingConfig: { thinkingLevel: "minimal" } } },
      onStepFinish: (step) => {
        run.usage.record(step);
        tokens += (step.usage?.inputTokens ?? 0) + (step.usage?.outputTokens ?? 0);
      },
    });
    return answer;
  }

  /**
   * One run, from a fresh session. With a deadline, the run (and its salvage)
   * is aborted when it passes, and the call throws a timeout.
   */
  async judge(state: RunState, opts: { deadlineMs?: number; seedNotes?: string | null } = {}): Promise<JudgeResult> {
    if (this.run) throw new Error("a run is already in progress");
    // Notes from before the move go in once, on the first run that has them,
    // and only into an empty memory block. After that the block is the notes,
    // even if the judge empties it.
    if (opts.seedNotes && !(await this.ctx.storage.get<boolean>(NOTES_SEEDED))) {
      if (!this.context.getBlock("memory")?.content.trim()) await this.seed(opts.seedNotes);
      await this.ctx.storage.put(NOTES_SEEDED, true);
    }
    const abort = new AbortController();
    const timer = opts.deadlineMs ? setTimeout(() => abort.abort(), opts.deadlineMs) : undefined;
    const timedOut = () => new Error(`judge timed out after ${Math.round((opts.deadlineMs ?? 0) / 1000)} s`);
    const rt = this.runtime();
    const capacity: RunCapacity = { primaryExhausted: false, quotaHits: 0 };
    const run: Run = {
      tools: new RunTools(rt.keys, rt.fetcher, undefined, rt.http),
      usage: new RunUsage(),
      limit: null,
      capacity,
      model: rt.model(capacity),
      verdict: null,
      system: "",
    };
    this.run = run;
    try {
      await this.clearMessages();
      const input = runInput(state);
      const turn = await this.runTurn({ input, signal: abort.signal });
      if (abort.signal.aborted) throw timedOut();
      if (turn.status === "error") throw new Error(`turn failed: ${JSON.stringify(turn)}`);

      let salvage: JudgeResult["salvage"] = null;
      let verdict = run.verdict;
      if (verdict === null) {
        const limit = run.limit ?? "no answer";
        const { digest, citable } = evidenceDigest(run.tools.evidence);
        const answer = await this.salvageAnswer(run, input, digest, abort.signal);
        if (abort.signal.aborted) throw timedOut();
        const checked = checkSalvaged(
          answer ?? { evidence: "The salvage request gave no answer.", sources: [], confidence: 0, notification: null },
          citable,
          limit,
        );
        verdict = checked.verdict;
        salvage = { outcome: checked.outcome, limit };
      }
      return {
        verdict,
        salvage,
        activity: run.tools.calls.map((c) => ({ tool: c.tool, detail: c.detail })),
        usage: {
          requests: run.usage.requests,
          toolCalls: run.usage.toolCalls,
          inputTokens: run.usage.inputTokens,
          outputTokens: run.usage.outputTokens,
          searches: run.tools.budget.used,
          quotaHits: capacity.quotaHits,
        },
      };
    } catch (e) {
      if (abort.signal.aborted) throw timedOut();
      throw e;
    } finally {
      clearTimeout(timer);
      this.run = null;
    }
  }
}

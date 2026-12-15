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

  /** Seed notes kept from before the move (the watch's mem0 notes, section 5) into the memory block. */
  async seed(notes: string): Promise<void> {
    await this.context.setBlock("memory", notes);
  }

  /**
   * The salvage request (torale-agent/salvage.py): outside the session, with no
   * history and no tools but final_result, from the run's input and evidence.
   * A failed request throws; it is not an answer.
   */
  private async salvageAnswer(run: Run, input: string, digest: string): Promise<Verdict | null> {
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
      providerOptions: { google: { thinkingConfig: { thinkingLevel: "minimal" } } },
      onStepFinish: (step) => {
        run.usage.record(step);
        tokens += (step.usage?.inputTokens ?? 0) + (step.usage?.outputTokens ?? 0);
      },
    });
    return answer;
  }

  /** One run, from a fresh session. */
  async judge(state: RunState): Promise<JudgeResult> {
    if (this.run) throw new Error("a run is already in progress");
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
      const turn = await this.runTurn({ input });
      if (turn.status === "error") throw new Error(`turn failed: ${JSON.stringify(turn)}`);

      let salvage: JudgeResult["salvage"] = null;
      let verdict = run.verdict;
      if (verdict === null) {
        const limit = run.limit ?? "no answer";
        const { digest, citable } = evidenceDigest(run.tools.evidence);
        const answer = await this.salvageAnswer(run, input, digest);
        const checked = checkSalvaged(
          answer ?? { evidence: "The salvage request gave no answer.", sources: [], confidence: 0, notification: null },
          citable,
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
    } finally {
      this.run = null;
    }
  }
}

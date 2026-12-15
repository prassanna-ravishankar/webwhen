// Keep a watch run inside its budget: a port of torale-agent/budget.py and the
// limits in runtime.py.
//
// - SearchBudget: a run may make SEARCH_BUDGET web searches. A slot is spent
//   only when the search returns results to the model; a failed search gives
//   it back.
// - trimSeenResults: once the model has acted on a search or fetch result,
//   later requests carry only its title, URL and opening text.
// - limitReached: the request, tool-call and token caps. Reaching one ends
//   the turn; the run is then salvaged from its evidence.
import type { ModelMessage } from "ai";

export const SEARCH_BUDGET = 8;
export const SEARCH_NUDGE_AT = 6;
export const TRIMMED_RESULT_CHARS = 300;

export const LIMITS = {
  requests: 20,
  toolCalls: 40,
  perRequestInputTokens: 128_000,
  totalTokens: 400_000,
} as const;

export const TRIMMED_TOOLS = new Set(["perplexity_search", "parallel_search", "twitter_search", "fetch_url"]);

export const SEARCH_BUDGET_SPENT =
  "No searches left in this run's budget. Decide from the results you already have, or use fetch_url on a page you already found.";
export const SEARCH_BUDGET_BUSY =
  "The rest of this run's search budget is held by your searches still running. If one of them fails, its slot comes back: then send this same search again if you still need it.";

export interface ToolError {
  error: string;
}

export class SearchBudget {
  used = 0;
  inFlight = 0;
  constructor(readonly budget: number | null = SEARCH_BUDGET) {}

  /**
   * Run one search against the budget. `search` returns the results, or a
   * ToolError for a failure; a failure or a throw refunds the slot.
   */
  async spend<T>(search: () => Promise<T | ToolError>): Promise<T | ToolError> {
    if (this.budget !== null && this.used >= this.budget) {
      return { error: this.inFlight > 0 ? SEARCH_BUDGET_BUSY : SEARCH_BUDGET_SPENT };
    }
    this.used++;
    this.inFlight++;
    try {
      const result = await search();
      if (isToolError(result)) this.used--;
      return result;
    } catch (e) {
      this.used--;
      throw e;
    } finally {
      this.inFlight--;
    }
  }

  /** The nudge the model gets from SEARCH_NUDGE_AT searches on, or "". */
  note(): string {
    if (this.budget === null || this.used < SEARCH_NUDGE_AT) return "";
    const left = Math.max(this.budget - this.used, 0);
    return `Searches used: ${this.used} of ${this.budget} (${left} left). Decide from what you have unless a specific gap remains; do not repeat a query that returned results, and use fetch_url to read a page you already found.`;
  }
}

export function isToolError(v: unknown): v is ToolError {
  return typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as ToolError).error === "string";
}

function cut(text: unknown): unknown {
  if (typeof text !== "string" || text.length <= TRIMMED_RESULT_CHARS) return text;
  return text.slice(0, TRIMMED_RESULT_CHARS).trimEnd() + "…";
}

type Json = Record<string, unknown>;

function trimResult(r: Json): Json {
  if ("snippet" in r) return { ...r, snippet: cut(r.snippet) };
  if (Array.isArray(r.excerpts)) {
    const text = cut((r.excerpts as string[]).join("\n"));
    return { ...r, excerpts: text ? [text] : [] };
  }
  if ("retweets" in r) return { ...r, text: cut(r.text) };
  if (typeof r.content === "string" && r.content) {
    const c = cut(r.content);
    return c === r.content ? r : { ...r, content: c, truncated: true };
  }
  return r;
}

function trimValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((r) => (typeof r === "object" && r !== null ? trimResult(r as Json) : r));
  if (typeof v === "object" && v !== null) return trimResult(v as Json);
  return v;
}

/** A tool result that brought something new: not an error, refusal or failed fetch. */
function succeeded(output: unknown): boolean {
  const o = output as { type?: string; value?: unknown };
  return (o?.type === "json" || o?.type === "text") && !isToolError(o.value);
}

function acted(m: ModelMessage): boolean {
  return m.role === "tool" && m.content.some((p) => p.type === "tool-result" && succeeded(p.output));
}

/**
 * Shorten search and fetch results the model has already acted on: a result
 * counts as read once a later tool call ran. The newest results go in whole.
 */
export function trimSeenResults(messages: ModelMessage[]): ModelMessage[] {
  let last = -1;
  messages.forEach((m, i) => {
    if (acted(m)) last = i;
  });
  return messages.map((m, i) => {
    if (i >= last || m.role !== "tool") return m;
    return {
      ...m,
      content: m.content.map((p) =>
        p.type === "tool-result" && TRIMMED_TOOLS.has(p.toolName) && p.output.type === "json"
          ? { ...p, output: { ...p.output, value: trimValue(p.output.value) as never } }
          : p,
      ),
    };
  });
}

export interface StepUsage {
  usage?: { inputTokens?: number; outputTokens?: number };
  toolCalls: readonly unknown[];
}

/** The first limit the run's steps so far have reached, or null. */
export function limitReached(steps: readonly StepUsage[]): string | null {
  let toolCalls = 0;
  let tokens = 0;
  for (const s of steps) {
    toolCalls += s.toolCalls.length;
    tokens += (s.usage?.inputTokens ?? 0) + (s.usage?.outputTokens ?? 0);
  }
  const lastInput = steps.at(-1)?.usage?.inputTokens ?? 0;
  if (steps.length >= LIMITS.requests) return `request_limit of ${LIMITS.requests}`;
  if (toolCalls > LIMITS.toolCalls) return `tool_calls_limit of ${LIMITS.toolCalls}`;
  if (lastInput > LIMITS.perRequestInputTokens) return `per_request_input_tokens_limit of ${LIMITS.perRequestInputTokens}`;
  if (tokens > LIMITS.totalTokens) return `total_tokens_limit of ${LIMITS.totalTokens}`;
  return null;
}

/** Usage totals for one run, for the report. */
export class RunUsage {
  requests = 0;
  toolCalls = 0;
  inputTokens = 0;
  outputTokens = 0;

  record(step: StepUsage): void {
    this.requests++;
    this.toolCalls += step.toolCalls.length;
    this.inputTokens += step.usage?.inputTokens ?? 0;
    this.outputTokens += step.usage?.outputTokens ?? 0;
  }
}

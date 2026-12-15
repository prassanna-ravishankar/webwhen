// Parity on torale-agent/evals/cases.yaml: each case as a watch's first run,
// real web tools, both arms. Labelled cases are scored on whether the run
// notified; the rest are recorded for the side-by-side with the Python agent.
// Search goes through run.py's search proxy: paid once per distinct request,
// replayed after that, and capped weekly on its own ledger line.
import { env } from "cloudflare:workers";
import { describe, it } from "vitest";

import type { JudgeResult } from "../src/agent/judge";
import { plan, type EvalEnv, type EvalJudge } from "./entry";

interface Case {
  name: string;
  inputs: { search_query: string; condition_description: string; category?: string };
  metadata?: { expected_notification?: boolean };
}

const E = env as unknown as EvalEnv;
const P = plan(E);
const CASES = (JSON.parse(E.EVAL_CASES || "[]") as Case[]).filter((c) => !P.only || P.only.includes(c.name));
const NOW = new Date().toISOString();

async function runCase(c: Case, arm: "A" | "B", repeat: number): Promise<void> {
  const stub = E.JUDGE.get(E.JUDGE.idFromName(`${arm}:parity:${c.name}:${E.EVAL_RUN_ID}:${repeat}`)) as unknown as EvalJudge;
  const r = (await stub.evalJudge({
    taskId: "00000000-0000-4000-8000-000000000000",
    now: NOW,
    searchQuery: c.inputs.search_query,
    condition: c.inputs.condition_description,
    lastKnownState: null,
    lastNotification: null,
    history: [],
  })) as JudgeResult;
  const expected = c.metadata?.expected_notification;
  const notified = r.verdict.notification != null;
  console.log(
    `EVAL_RESULT ${JSON.stringify({
      suite: "parity",
      run: E.EVAL_RUN_ID,
      model: E.MODEL_ID,
      arm,
      case: c.name,
      repeat,
      expected: expected ?? null,
      notified,
      pass: expected === undefined ? null : notified === expected,
      confidence: r.verdict.confidence,
      sources: r.verdict.sources.length,
      next_run: r.verdict.next_run ?? null,
      salvage: r.salvage,
      usage: r.usage,
      tools: r.activity.map((a) => a.tool),
    })}`,
  );
}

const arms = P.arms ?? ["A", "B"];
const repeats = P.repeats ?? 1;

describe("parity cases", () => {
  for (const c of CASES) {
    for (const arm of arms) {
      for (let repeat = 0; repeat < repeats; repeat++) {
        it(`${c.name} arm ${arm} #${repeat}`, () => runCase(c, arm, repeat));
      }
    }
  }
});

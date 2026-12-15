// Real-input parity: each watch's current state, exported read-only from
// production into a local file that run.py passes in (never committed). One run
// per watch, real search through the proxy. Results carry decisions and counts,
// never watch text, and stay in run.py's private directory.
import { env } from "cloudflare:workers";
import { describe, it } from "vitest";

import type { JudgeResult } from "../src/agent/judge";
import type { RunRecord } from "../src/agent/prompt";
import type { EvalEnv, EvalJudge } from "./entry";

/** One exported watch. id is a synthetic UUID; nothing ties it to the production row. */
export interface RealWatch {
  id: string;
  searchQuery: string;
  condition: string | null;
  lastKnownState: string | null;
  /** The last successful runs, most recent first. */
  history: RunRecord[];
}

const E = env as unknown as EvalEnv;
if (E.EVAL_PRIVATE !== "1") throw new Error("real inputs run only in private mode (run.py --inputs)");
const WATCHES = JSON.parse(E.EVAL_INPUTS || "[]") as RealWatch[];
const NOW = new Date().toISOString();

async function runWatch(w: RealWatch): Promise<void> {
  const stub = E.JUDGE.get(E.JUDGE.idFromName(`real:${w.id}:${E.EVAL_RUN_ID}`)) as unknown as EvalJudge;
  await stub.prepare(`real:${w.id}`, null);
  const last = w.history.find((h) => h.notification);
  let line: Record<string, unknown> = { suite: "real", run: E.EVAL_RUN_ID, model: E.MODEL_ID, side: "ts", watch: w.id };
  try {
    const r = (await stub.evalJudge({
      taskId: w.id,
      now: NOW,
      searchQuery: w.searchQuery,
      condition: w.condition,
      lastKnownState: w.lastKnownState,
      lastNotification: last ? { text: last.notification!, at: last.completedAt ?? NOW } : null,
      history: w.history,
    })) as JudgeResult;
    line = {
      ...line,
      notified: r.verdict.notification != null,
      confidence: r.verdict.confidence,
      sources: r.verdict.sources.length,
      salvage: r.salvage?.outcome ?? null,
      usage: r.usage,
    };
  } catch (e) {
    line = { ...line, error: String(e).slice(0, 200) };
  }
  console.log(`EVAL_RESULT ${JSON.stringify(line)}`);
}

describe("real watches", () => {
  for (const w of WATCHES) it(w.id, () => runWatch(w));
});

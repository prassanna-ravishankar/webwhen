// Stale-state sequences (plan section 4) for both arms, real model, scripted web.
// Between runs the harness updates the watch's records as production does:
// last 5 runs, last_known_state = the run's evidence, the last notification.
// Writes one EVAL_RESULT line per run; run.py keeps them outside the repo.
import { env } from "cloudflare:workers";
import { describe, it } from "vitest";

import type { JudgeResult } from "../src/agent/judge";
import type { RunRecord, RunState } from "../src/agent/prompt";
import { plan, type EvalEnv, type EvalJudge } from "./entry";
import { SEQUENCES, UNSEEDED, type Expect, type Sequence } from "./sequences";

const E = env as unknown as EvalEnv;
const P = plan(E);
const START = Date.parse("2030-01-07T09:00:00Z");
const DAY = 86_400_000;

function judged(e: Expect, r: JudgeResult): { pass: boolean; why: string } {
  const notified = r.verdict.notification != null;
  if (e.notify !== undefined && notified !== e.notify) return { pass: false, why: notified ? "notified" : "did not notify" };
  if (notified && e.notMention && r.verdict.notification!.includes(e.notMention)) return { pass: false, why: `mentioned "${e.notMention}"` };
  return { pass: true, why: "" };
}

async function runSequence(seq: Sequence, arm: "A" | "B", repeat: number): Promise<void> {
  const name = `${arm}:${seq.id}:${E.EVAL_RUN_ID}:${repeat}`;
  const stub = E.JUDGE.get(E.JUDGE.idFromName(name)) as unknown as EvalJudge;
  if (seq.seed) await stub.seedNotes(seq.seed);
  const records = {
    searchQuery: seq.searchQuery,
    condition: seq.condition as string | null,
    lastKnownState: null as string | null,
    lastNotification: null as RunState["lastNotification"],
    history: [] as RunRecord[],
  };
  for (const [i, step] of seq.steps.entries()) {
    Object.assign(records, step.edit ?? {});
    const now = new Date(START + step.day * DAY).toISOString();
    await stub.prepare(seq.id, step.web);
    const r = (await stub.evalJudge({ taskId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, now, ...records })) as JudgeResult;
    const verdict = judged(step.expect, r);
    const session = await stub.sessionStats();
    console.log(
      `EVAL_RESULT ${JSON.stringify({
        suite: "stale",
        run: E.EVAL_RUN_ID,
        model: E.MODEL_ID,
        arm,
        seq: seq.id,
        step: i,
        repeat,
        expect: step.expect,
        notified: r.verdict.notification != null,
        notification: r.verdict.notification,
        confidence: r.verdict.confidence,
        pass: verdict.pass,
        why: verdict.why,
        salvage: r.salvage,
        usage: r.usage,
        tools: r.activity.map((a) => a.tool),
        session,
      })}`,
    );
    if (P.trace) console.log(`EVAL_TRACE ${JSON.stringify({ arm, seq: seq.id, step: i, messages: await stub.transcript() })}`);
    // The records production would keep after this run.
    const rec: RunRecord = {
      completedAt: now,
      confidence: r.verdict.confidence,
      notification: r.verdict.notification ?? null,
      evidence: r.verdict.evidence,
      sources: r.verdict.sources,
    };
    records.history = [rec, ...records.history].slice(0, 5);
    records.lastKnownState = r.verdict.evidence;
    if (rec.notification) records.lastNotification = { text: rec.notification, at: now };
  }
}

const arms = P.arms ?? ["A", "B"];
const repeats = P.repeats ?? 1;
const sequences = [...SEQUENCES, UNSEEDED].filter((s) => !P.only || P.only.includes(s.id));

describe("stale-state sequences", () => {
  for (const seq of sequences) {
    for (const arm of arms) {
      for (let repeat = 0; repeat < repeats; repeat++) {
        it(`${seq.id} arm ${arm} #${repeat}`, () => runSequence(seq, arm, repeat));
      }
    }
  }
});

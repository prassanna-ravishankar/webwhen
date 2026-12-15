// Arm B storage simulation (plan section 4): how a continuous session grows
// over a year at daily cadence, and over a week at 15-minute cadence, with and
// without the retention rule. Scripted model, scripted search results shaped
// like production's (5 results, ~1000 characters each, 3 searches a run), and
// the production compaction threshold. Prints one SIM line per checkpoint.
// Run with: npm run sim
import { env } from "cloudflare:workers";
import { describe, it } from "vitest";

import type { RunState } from "../src/agent/prompt";
import type { Env } from "./entry";
import type { ModelStep } from "./judge-entry";

const E = env as unknown as Env;
const START = Date.parse("2030-01-07T09:00:00Z");

const search = (q: string): ModelStep => ({ calls: [{ name: "perplexity_search", input: { query: q } }], inputTokens: 4000 });
const final: ModelStep = {
  calls: [{ name: "final_result", input: { evidence: "Nothing new on the vendor page or in the news. ".repeat(4), sources: ["https://example.test/a"], confidence: 80, notification: null } }],
  inputTokens: 6000,
};
const LOOP: ModelStep[] = [search("a"), search("b"), search("c"), final];

function state(now: number, i: number): RunState {
  return {
    taskId: "00000000-0000-4000-8000-000000000001",
    now: new Date(now).toISOString(),
    searchQuery: "Has the widget shipped?",
    condition: "The widget ships to customers",
    lastKnownState: `Not shipped as of run ${i}.`,
    lastNotification: null,
    history: [],
  };
}

async function simulate(label: string, runs: number, everyMs: number, keepRuns: number | null) {
  const stub = E.JUDGE.get(E.JUDGE.idFromName(`B:${label}`)) as unknown as {
    simulate(o: { shape: { results: number; chars: number }; keepRuns: number | null; loop: ModelStep[] }): Promise<void>;
    simRun(s: RunState): Promise<{ notified: boolean }>;
    storageStats(): Promise<{ dbBytes: number; rows: number; rowBytes: number; compactions: number; visible: number }>;
  };
  await stub.simulate({ shape: { results: 5, chars: 1000 }, keepRuns, loop: LOOP });
  const every = Math.max(1, Math.floor(runs / 12));
  const t0 = Date.now();
  for (let i = 0; i < runs; i++) {
    await stub.simRun(state(START + i * everyMs, i));
    if ((i + 1) % every === 0 || i === runs - 1) {
      const s = await stub.storageStats();
      console.log(`SIM ${JSON.stringify({ label, retention: keepRuns === null ? "90d" : `${keepRuns} runs or 90d`, run: i + 1, ...s, wallMs: Date.now() - t0 })}`);
    }
  }
}

const DAY = 86_400_000;
describe("arm B storage", () => {
  it("daily for a year, retention 30 runs / 90 days", () => simulate("year-daily-retain", 365, DAY, 30));
  it("daily for a year, 90-day rule only", () => simulate("year-daily-90d-only", 365, DAY, null));
  it("every 15 minutes for a week, retention", () => simulate("week-15m-retain", 672, 15 * 60_000, 30));
  it("every 15 minutes for a week, 90-day rule only", () => simulate("week-15m-90d-only", 672, 15 * 60_000, null));
});

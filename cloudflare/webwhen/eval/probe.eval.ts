// One tiny request through the gateway, before any eval: run.py then checks
// the gateway priced it (cost above 0 in its log), or stops.
import { env } from "cloudflare:workers";
import { generateText } from "ai";
import { expect, it } from "vitest";

import { gatewayModel, type SpendGuard } from "../src/agent/model";
import { gatewayConfig, ledgerGuard, type EvalEnv } from "./entry";

const E = env as unknown as EvalEnv;

it("probe: one priced request through webwhen-dev", async () => {
  const ledger = ledgerGuard(E);
  let logId: string | null = null;
  const guard: SpendGuard = {
    reserve: ledger.reserve,
    settle: async (u, held) => {
      logId = u.logId;
      await ledger.settle(u, held);
    },
  };
  const model = gatewayModel(gatewayConfig(E, { purpose: "probe" }), guard, { primaryExhausted: false, quotaHits: 0 }, E.MODEL_ID);
  const { text } = await generateText({ model, prompt: "Reply with the single word: ok", maxRetries: 0, maxOutputTokens: 16 });
  // Usage is settled from a copy of the response, so it can land just after.
  for (let i = 0; i < 50 && logId === null; i++) await new Promise((r) => setTimeout(r, 100));
  console.log(`EVAL_PROBE ${JSON.stringify({ logId, replied: text.length > 0 })}`);
  expect(logId).not.toBeNull();
});

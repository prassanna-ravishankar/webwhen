// Real-model evals. Started only by eval/run.py, which puts the keys in this
// process's environment; they become bindings here and are never written out.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const PASSED = [
  "ACCOUNT_ID",
  "GATEWAY_TOKEN",
  "GEMINI_PRIMARY",
  "GEMINI_FALLBACK",
  "PERPLEXITY_KEY",
  "PARALLEL_KEY",
  "TWITTER_KEY",
  "WEEK_SPENT_USD",
  "EVAL_RUN_ID",
  "MODEL_ID",
  "EVAL_CASES",
  "EVAL_PLAN",
] as const;

export default defineConfig(() => {
  if (!process.env.EVAL_RUN_ID) throw new Error("start evals with eval/run.py");
  const bindings = Object.fromEntries(PASSED.map((k) => [k, process.env[k] ?? ""]));
  return {
    plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.eval.jsonc" }, miniflare: { bindings } })],
    test: {
      root: import.meta.dirname,
      include: [process.env.EVAL_SUITE ?? "*.eval.ts"],
      testTimeout: 15 * 60_000,
      fileParallelism: false,
      maxConcurrency: 1,
    },
  };
});

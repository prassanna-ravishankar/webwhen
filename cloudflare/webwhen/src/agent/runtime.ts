// The production judge: one object per watch (named by task id), called by the
// watch's runtime for each run. Model traffic goes through AI Gateway with the
// paid Gemini key only, and the gateway keeps metadata, never bodies.

import { WatchJudge, type JudgeRuntime } from "./judge";
import { DEFAULT_MODEL, gatewayModel, type GatewayConfig, type SpendGuard } from "./model";
import { plainFetcher } from "./tools";

export interface JudgeEnv {
  ACCOUNT_ID?: string;
  GATEWAY_ID?: string;
  GATEWAY_TOKEN?: string;
  GEMINI_API_KEY?: string;
  PERPLEXITY_API_KEY?: string;
  PARALLEL_API_KEY?: string;
  TWITTER_API_KEY?: string;
  BLIPBIRD_API_KEY?: string;
  MODEL_ID?: string;
}

// Production has no spend cap per run, as today; the run's usage is logged by
// the watch runtime.
const UNCAPPED: SpendGuard = { reserve: async () => 0, settle: async () => {} };

export function judgeGateway(env: JudgeEnv): GatewayConfig {
  const missing = (["ACCOUNT_ID", "GATEWAY_ID", "GATEWAY_TOKEN", "GEMINI_API_KEY"] as const).filter((k) => !env[k]);
  if (missing.length) throw new Error(`agent task failed: judge is not configured (${missing.join(", ")})`);
  return {
    accountId: env.ACCOUNT_ID!,
    gatewayId: env.GATEWAY_ID!,
    token: env.GATEWAY_TOKEN!,
    keys: { primary: env.GEMINI_API_KEY! },
    metadata: { env: "prod", lane: "watch" },
    logPayload: false,
  };
}

export class JudgeAgent extends WatchJudge<Cloudflare.Env> {
  protected runtime(): JudgeRuntime {
    const env = this.env as unknown as JudgeEnv;
    const gateway = judgeGateway(env);
    return {
      model: (capacity) => gatewayModel(gateway, UNCAPPED, capacity, env.MODEL_ID || DEFAULT_MODEL),
      keys: {
        perplexity: env.PERPLEXITY_API_KEY ?? "",
        parallel: env.PARALLEL_API_KEY ?? "",
        twitter: env.TWITTER_API_KEY ?? "",
        blipbird: env.BLIPBIRD_API_KEY,
      },
      // Browser Run replaces this fetcher in a later change.
      fetcher: plainFetcher(),
    };
  }
}

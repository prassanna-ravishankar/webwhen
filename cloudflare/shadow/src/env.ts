// What each container is given. The API gets the database and nothing that reaches a
// model; the agent gets model and search keys and nothing that reaches the database.
import { AGENT_HOST } from "./policy";

/** Worker secrets (wrangler secret put, from 1Password via deploy.py). */
export interface Secrets {
  DATABASE_URL: string;
  GCP_SA_KEY: string;
  GEMINI_API_KEY: string;
  GEMINI_FALLBACK_API_KEY: string;
  PERPLEXITY_API_KEY: string;
  PARALLEL_API_KEY: string;
  TWITTERIO_API_KEY: string;
  MEM0_API_KEY: string;
}

/** API + APScheduler against torale_shadow. */
export function apiEnv(env: Secrets): Record<string, string> {
  return {
    WEBWHEN_SHADOW: "true",
    DB_POOL_MAX: "3",
    DATABASE_URL: env.DATABASE_URL,
    GCP_SA_KEY: env.GCP_SA_KEY,
    CLOUDSQL_INSTANCE: "baldmaninc:us-central1:clusterkit-db",
    AGENT_URL: `http://${AGENT_HOST}`,
    MEMORY_HYGIENE: "off",
    MEMORY_CONSOLIDATION: "off",
    POSTHOG_ENABLED: "false",
    FRONTEND_URL: "https://webwhen.ai",
    API_URL: "https://shadow.invalid",
    MAX_USERS: "100",
  };
}

/** Monitoring agent. */
export function agentEnv(env: Secrets): Record<string, string> {
  return {
    WEBWHEN_SHADOW: "true",
    AGENT_URL: `http://${AGENT_HOST}`,
    GEMINI_API_KEY: env.GEMINI_API_KEY,
    GEMINI_FALLBACK_API_KEY: env.GEMINI_FALLBACK_API_KEY,
    PERPLEXITY_API_KEY: env.PERPLEXITY_API_KEY,
    PARALLEL_API_KEY: env.PARALLEL_API_KEY,
    TWITTERIO_API_KEY: env.TWITTERIO_API_KEY,
    MEM0_API_KEY: env.MEM0_API_KEY,
    MEM0_TELEMETRY: "false",
    MODEL_THINKING_LEVEL: "minimal",
    SHARED_MEMORY_RECALL: "true",
  };
}

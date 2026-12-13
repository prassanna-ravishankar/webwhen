import { describe, expect, it } from "vitest";

import deploy from "../deploy.py?raw";
import entrypoint from "../shadow-entrypoint.sh?raw";
import { agentEnv, apiEnv, type Secrets } from "../src/env";

const secrets: Secrets = {
  DATABASE_URL: "db",
  GCP_SA_KEY: "gcp",
  GEMINI_API_KEY: "gemini",
  GEMINI_FALLBACK_API_KEY: "gemini-fallback",
  PERPLEXITY_API_KEY: "perplexity",
  PARALLEL_API_KEY: "parallel",
  TWITTERIO_API_KEY: "twitter",
  MEM0_API_KEY: "mem0",
};

const passed = (vars: Record<string, string>) =>
  Object.keys(secrets).filter((name) => Object.values(vars).includes(secrets[name as keyof Secrets]));

describe("container environment", () => {
  it("gives the API the database and no model or search key", () => {
    expect(passed(apiEnv(secrets)).sort()).toEqual(["DATABASE_URL", "GCP_SA_KEY"]);
  });

  it("gives the agent model and search keys and no database access", () => {
    expect(passed(agentEnv(secrets)).sort()).toEqual([
      "GEMINI_API_KEY",
      "GEMINI_FALLBACK_API_KEY",
      "MEM0_API_KEY",
      "PARALLEL_API_KEY",
      "PERPLEXITY_API_KEY",
      "TWITTERIO_API_KEY",
    ]);
  });

  it("runs both containers in shadow mode", () => {
    expect(apiEnv(secrets).WEBWHEN_SHADOW).toBe("true");
    expect(agentEnv(secrets).WEBWHEN_SHADOW).toBe("true");
  });

  it("refuses to start either container outside shadow mode, before anything else runs", () => {
    const guard = entrypoint.indexOf('[ "${WEBWHEN_SHADOW:-}" = "true" ] || {');
    expect(guard).toBeGreaterThan(0);
    for (const later of ["cloud-sql-proxy", 'exec "$@"', "certifi"]) {
      expect(entrypoint.indexOf(later)).toBeGreaterThan(guard);
    }
  });

  it("uses every secret deploy.py pushes, and no other", () => {
    const start = deploy.indexOf("SECRETS = {");
    const block = deploy.slice(start, deploy.indexOf("\n}", start));
    const pushed = [...block.matchAll(/^\s+"([A-Z0-9_]+)":/gm)].map((m) => m[1]);
    expect([...pushed, "DATABASE_URL"].sort()).toEqual(Object.keys(secrets).sort());
  });
});

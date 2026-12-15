import path from "node:path";

import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./test/wrangler.test.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    // SIM=1 runs only the arm B storage simulation (minutes, not part of npm test).
    test: process.env.SIM ? { include: ["test/storage.sim.ts"], testTimeout: 1_800_000 } : { include: ["test/**/*.test.ts"] },
  };
});

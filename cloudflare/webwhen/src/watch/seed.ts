// Seeding on request: the cutover's step 5 ("seed one agent per active watch
// from tasks.next_run") and a staging soak's start, without an HTTP surface.
// Inserting runtime_flags ('seed_requested', 1) asks for it; the next cron
// tick claims the flag (so one tick does the work) and seeds every active
// watch whose object holds no wake. A watch that already has one (a run in
// flight, a retry or a watchdog all hold one) is left alone, so a repeated
// request changes nothing. If the work fails or any watch errors, the flag
// is set again and the next tick retries. The kill switch still decides
// whether a seeded wake runs a turn.

import { getAgentByName } from "agents";

import type { WatchAgent } from "./agent";

export interface SeedEnv {
  DB: D1Database;
  WATCH: DurableObjectNamespace<WatchAgent>;
}

export interface SeedReport {
  active: number;
  seeded: string[];
  skipped: number;
  errors: { taskId: string; error: string }[];
}

const CONCURRENCY = 6;

export async function seedIfRequested(env: SeedEnv): Promise<SeedReport | null> {
  const claimed = await env.DB.prepare(
    "UPDATE runtime_flags SET enabled = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z' WHERE name = 'seed_requested' AND enabled = 1 RETURNING name",
  ).first();
  if (!claimed) return null;
  try {
    const report = await seedActive(env);
    if (report.errors.length) await rerequest(env);
    return report;
  } catch (e) {
    await rerequest(env);
    throw e;
  }
}

async function rerequest(env: SeedEnv): Promise<void> {
  await env.DB.prepare("UPDATE runtime_flags SET enabled = 1 WHERE name = 'seed_requested'").run();
}

async function seedActive(env: SeedEnv): Promise<SeedReport> {
  const { results: active } = await env.DB.prepare("SELECT id, next_run FROM tasks WHERE state = 'active' ORDER BY id").all<{
    id: string;
    next_run: string | null;
  }>();
  const report: SeedReport = { active: active.length, seeded: [], skipped: 0, errors: [] };
  const one = async (t: { id: string; next_run: string | null }) => {
    try {
      const stub = await getAgentByName(env.WATCH, t.id);
      if ((await stub.seedIfIdle(t.id, t.next_run)) === null) report.skipped++;
      else report.seeded.push(t.id);
    } catch (e) {
      report.errors.push({ taskId: t.id, error: String(e) });
    }
  };
  for (let i = 0; i < active.length; i += CONCURRENCY) await Promise.all(active.slice(i, i + CONCURRENCY).map(one));
  report.seeded.sort();
  const line = JSON.stringify({ event: "watch_seed", ...report, seeded: report.seeded.length });
  if (report.errors.length) console.error(line);
  else console.log(line);
  return report;
}

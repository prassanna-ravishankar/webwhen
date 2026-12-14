// The health cron: detects, repairs nothing. It reports
// - overdue: an active watch whose next_run is missing or past by more than
//   OVERDUE_MS;
// - stuck: an execution still `running` after STUCK_MS;
// - drift: an active watch whose object does not hold exactly one wake, or
//   whose wake differs from tasks.next_run. While the kill switch is on, wakes
//   are re-armed every 5 minutes against the original due time, so only the
//   count is compared.

import { getAgentByName } from "agents";

import type { WatchAgent } from "./agent";
import { D1WatchStore } from "./store";
import { d1Time, parseTime } from "./time";

export const OVERDUE_MS = 15 * 60_000;
export const STUCK_MS = 30 * 60_000;
const SAME_MS = 1_000; // the scheduler keeps whole seconds

export interface HealthReport {
  paused: boolean;
  active: number;
  overdue: string[];
  stuck: string[];
  drift: { taskId: string; nextRun: string | null; wakes: number[] }[];
}

export interface HealthEnv {
  DB: D1Database;
  WATCH: DurableObjectNamespace<WatchAgent>;
}

export async function checkHealth(env: HealthEnv, nowMs: number): Promise<HealthReport> {
  const paused = await new D1WatchStore(env.DB).paused();
  const { results: active } = await env.DB.prepare("SELECT id, next_run FROM tasks WHERE state = 'active' ORDER BY id").all<{
    id: string;
    next_run: string | null;
  }>();
  const { results: stuck } = await env.DB.prepare("SELECT id FROM task_executions WHERE status = 'running' AND started_at < ? ORDER BY id")
    .bind(d1Time(nowMs - STUCK_MS))
    .all<{ id: string }>();

  const report: HealthReport = { paused, active: active.length, overdue: [], stuck: stuck.map((r) => r.id), drift: [] };
  for (const task of active) {
    const due = parseTime(task.next_run);
    if (due === null || due < nowMs - OVERDUE_MS) report.overdue.push(task.id);
    const wakes = await (await getAgentByName(env.WATCH, task.id)).pendingWakes();
    const differs = wakes.length !== 1 || (!paused && (due === null || Math.abs(wakes[0] - due) > SAME_MS));
    if (differs) report.drift.push({ taskId: task.id, nextRun: task.next_run, wakes });
  }

  const line = JSON.stringify({ event: "watch_health", ...report });
  if (report.overdue.length || report.stuck.length || report.drift.length) console.error(line);
  else console.log(line);
  return report;
}

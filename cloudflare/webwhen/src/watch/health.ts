// The health cron: detects, repairs nothing. It reports
// - overdue: an active watch whose next_run is missing or past by more than
//   OVERDUE_MS (not while the kill switch is on, when every watch waits);
// - stuck: an execution still `running` after STUCK_MS;
// - drift: an active watch whose object does not hold exactly one wake, or
//   whose tasks.next_run is neither the wake's time nor its run's due time (a
//   wake re-armed by the kill switch or a watchdog keeps the run's due time);
// - errors: a watch whose object could not be asked.

import { getAgentByName } from "agents";

import type { WakePayload, WatchAgent } from "./agent";
import { D1WatchStore } from "./store";
import { d1Time, parseTime } from "./time";

export const OVERDUE_MS = 15 * 60_000;
export const STUCK_MS = 30 * 60_000;
const CONCURRENCY = 6;

export interface HealthReport {
  paused: boolean;
  active: number;
  overdue: string[];
  stuck: string[];
  drift: { taskId: string; nextRun: string | null; wakes: WakePayload[] }[];
  errors: { taskId: string; error: string }[];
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

  const report: HealthReport = { paused, active: active.length, overdue: [], stuck: stuck.map((r) => r.id), drift: [], errors: [] };
  const check = async (task: { id: string; next_run: string | null }) => {
    const due = parseTime(task.next_run);
    if (!paused && (due === null || due < nowMs - OVERDUE_MS)) report.overdue.push(task.id);
    try {
      const wakes = await (await getAgentByName(env.WATCH, task.id)).pendingWakes();
      const matches = wakes.length === 1 && due !== null && (wakes[0].atMs === due || wakes[0].dueAtMs === due);
      if (!matches) report.drift.push({ taskId: task.id, nextRun: task.next_run, wakes });
    } catch (e) {
      report.errors.push({ taskId: task.id, error: String(e) });
    }
  };
  for (let i = 0; i < active.length; i += CONCURRENCY) await Promise.all(active.slice(i, i + CONCURRENCY).map(check));
  report.drift.sort((a, b) => a.taskId.localeCompare(b.taskId));
  report.errors.sort((a, b) => a.taskId.localeCompare(b.taskId));
  report.overdue.sort();

  const line = JSON.stringify({ event: "watch_health", ...report });
  if (report.overdue.length || report.stuck.length || report.drift.length || report.errors.length) console.error(line);
  else console.log(line);
  return report;
}

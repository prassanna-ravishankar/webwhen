// The health cron: detects, repairs nothing. It reports
// - overdue: an active watch whose next_run is missing or past by more than
//   OVERDUE_MS (not while the kill switch is on, when every watch waits);
// - stuck: an execution still `running` after STUCK_MS;
// - email limited: a condition email given up on in the last day because
//   Email Sending's daily or rate limit kept refusing it (the account's quota
//   is too low: ask Cloudflare for more). The alert itself still arrives:
//   ALERT_TO is a verified destination address, and sends to those do not
//   count toward the quota and go out after it is reached;
// - drift: an active watch whose object does not hold exactly one wake, or
//   whose tasks.next_run is neither the wake's time nor its run's due time (a
//   wake re-armed by the kill switch or a watchdog keeps the run's due time);
// - errors: a watch whose object could not be asked.
// Each report is kept in health_report, where GET /health reads it. Findings
// are emailed (EMAIL to ALERT_TO) when they appear, when they change
// (at most once per ALERT_MIN_GAP_MS), again every ALERT_REPEAT_MS while they
// stay, and once when they clear; so is a check that fails outright.

import { getAgentByName } from "agents";

import type { WakePayload, WatchAgent } from "./agent";
import { D1WatchStore } from "./store";
import { d1Time, parseTime } from "./time";

export const OVERDUE_MS = 15 * 60_000;
export const STUCK_MS = 30 * 60_000;
export const EMAIL_LIMIT_WINDOW_MS = 24 * 3_600_000;
// notification_sends.error_message for a send the limits refused to the end.
export const EMAIL_LIMIT_ERRORS = ["Email E_DAILY_LIMIT_EXCEEDED", "Email E_RATE_LIMIT_EXCEEDED"];
// Two missed cron ticks: the report is stale and /health says so.
export const STALE_MS = 45 * 60_000;
export const ALERT_REPEAT_MS = 6 * 3600_000;
export const ALERT_MIN_GAP_MS = 3600_000;
const ALERT_FROM = { email: "alerts@mail.webwhen.ai", name: "webwhen alerts" };
const CONCURRENCY = 6;

export interface HealthReport {
  paused: boolean;
  active: number;
  overdue: string[];
  stuck: string[];
  // Execution ids.
  emailLimited: string[];
  drift: { taskId: string; nextRun: string | null; wakes: WakePayload[] }[];
  errors: { taskId: string; error: string }[];
}

// The send_email binding's builder form.
export interface AlertMailer {
  send(message: { from: { email: string; name: string }; to: string; subject: string; text: string }): Promise<unknown>;
}

export interface HealthEnv {
  DB: D1Database;
  WATCH: DurableObjectNamespace<WatchAgent>;
  EMAIL?: AlertMailer;
  ALERT_TO?: string;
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

  const { results: limited } = await env.DB.prepare(
    `SELECT execution_id FROM notification_sends WHERE status = 'failed' AND error_message IN (${EMAIL_LIMIT_ERRORS.map(() => "?").join(", ")}) AND created_at >= ? AND execution_id IS NOT NULL ORDER BY execution_id`,
  )
    .bind(...EMAIL_LIMIT_ERRORS, d1Time(nowMs - EMAIL_LIMIT_WINDOW_MS))
    .all<{ execution_id: string }>();

  const report: HealthReport = {
    paused,
    active: active.length,
    overdue: [],
    stuck: stuck.map((r) => r.id),
    emailLimited: limited.map((r) => r.execution_id),
    drift: [],
    errors: [],
  };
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
  if (findings(report)) console.error(line);
  else console.log(line);
  try {
    await env.DB.prepare(
      "INSERT INTO health_report (id, checked_at, report) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET checked_at = excluded.checked_at, report = excluded.report",
    )
      .bind(new Date(nowMs).toISOString(), JSON.stringify(report))
      .run();
  } catch (e) {
    console.error(JSON.stringify({ event: "watch_health_store_failed", error: String(e).slice(0, 500) }));
    return report;
  }
  // A failed send leaves the last alert as it was, so the next tick retries.
  await alert(env, report, nowMs).catch((e) =>
    console.error(JSON.stringify({ event: "watch_health_alert_failed", error: String(e).slice(0, 500) })),
  );
  return report;
}

// What an alert is about: the finding ids, so a change is a new alert.
export function alertKey(r: HealthReport): string {
  if (!findings(r)) return "";
  return JSON.stringify({
    overdue: r.overdue,
    stuck: r.stuck,
    // Only when present, so keys stored before this finding existed still match.
    ...(r.emailLimited.length ? { emailLimited: r.emailLimited } : {}),
    drift: r.drift.map((d) => d.taskId),
    errors: r.errors.map((e) => e.taskId),
  });
}

// Whether to email now, given what was last emailed (open = an alert not yet
// resolved). A first alert goes at once; a change, a repeat or a resolve waits
// out the minimum gap, so a flapping watch sends at most one email an hour.
export function alertDue(key: string, prev: { key: string; atMs: number }, nowMs: number): boolean {
  const since = nowMs - prev.atMs;
  if (!key) return prev.key !== "" && since >= ALERT_MIN_GAP_MS;
  if (prev.key === "") return true;
  if (key !== prev.key) return since >= ALERT_MIN_GAP_MS;
  return since >= ALERT_REPEAT_MS;
}

const ALERT_STATE_SQL =
  "INSERT INTO health_report (id, checked_at, report, alert_key, alerted_at) VALUES (1, ?, '{}', ?, ?) ON CONFLICT (id) DO UPDATE SET alert_key = excluded.alert_key, alerted_at = excluded.alerted_at";

// Email `subject`/`text` for alert `key` if due. The state is written before
// the send and put back if the send fails, so a send is never repeated
// because a later write failed.
export async function alertFor(env: HealthEnv, key: string, subject: string, text: string, nowMs: number): Promise<boolean> {
  if (!env.EMAIL || !env.ALERT_TO) return false;
  const row = await env.DB.prepare("SELECT alert_key, alerted_at FROM health_report WHERE id = 1").first<{ alert_key: string; alerted_at: string | null }>();
  const prev = { key: row?.alert_key ?? "", atMs: row?.alerted_at ? Date.parse(row.alerted_at) || 0 : 0 };
  if (!alertDue(key, prev, nowMs)) return false;
  const at = new Date(nowMs).toISOString();
  await env.DB.prepare(ALERT_STATE_SQL).bind(at, key, at).run();
  try {
    await env.EMAIL.send({ from: ALERT_FROM, to: env.ALERT_TO, subject, text });
  } catch (e) {
    await env.DB.prepare(ALERT_STATE_SQL).bind(at, prev.key, row?.alerted_at ?? null).run();
    throw e;
  }
  console.log(JSON.stringify({ event: "watch_health_alert", subject }));
  return true;
}

async function alert(env: HealthEnv, report: HealthReport, nowMs: number): Promise<void> {
  const key = alertKey(report);
  const lines = [
    `Checked ${new Date(nowMs).toISOString()}. Active watches: ${report.active}${report.paused ? " (kill switch on)" : ""}.`,
    `Overdue: ${report.overdue.length}. Stuck runs: ${report.stuck.length}. Email limited: ${report.emailLimited.length}. Drift: ${report.drift.length}. Unreachable: ${report.errors.length}.`,
    "",
    ...report.overdue.map((id) => `overdue  ${id}`),
    ...report.stuck.map((id) => `stuck    execution ${id}`),
    ...report.emailLimited.map((id) => `email    execution ${id} refused by the Email Sending limit (ask Cloudflare for a higher quota)`),
    ...report.drift.map((d) => `drift    ${d.taskId} next_run=${d.nextRun ?? "null"} wakes=${d.wakes.length}`),
    ...report.errors.map((e) => `error    ${e.taskId} ${e.error.slice(0, 200)}`),
  ];
  const subject = key ? `webwhen health: ${findings(report)} finding(s)` : "webwhen health: resolved";
  await alertFor(env, key, subject, lines.join("\n"), nowMs);
}

// The check itself failed (D1 unreadable, say): alert as a finding of its own.
export async function alertCheckFailed(env: HealthEnv, error: unknown, nowMs: number): Promise<void> {
  const text = `The health check failed at ${new Date(nowMs).toISOString()}: ${String(error).slice(0, 500)}`;
  await alertFor(env, "check_failed", "webwhen health: the check failed", text, nowMs).catch((e) =>
    console.error(JSON.stringify({ event: "watch_health_alert_failed", error: String(e).slice(0, 500) })),
  );
}

const findings = (r: HealthReport) => r.overdue.length + r.stuck.length + (r.emailLimited?.length ?? 0) + r.drift.length + r.errors.length;

export interface HealthStatus {
  status: "healthy" | "degraded" | "stale";
  checked_at: string | null;
  overdue?: number;
  stuck?: number;
  email_limited?: number;
  drift?: number;
  errors?: number;
}

// The latest report as /health shows it: finding counts only. "stale" when
// there is none, or it is older than STALE_MS (the cron has stopped), or its
// time does not parse.
export async function healthStatus(db: D1Database, nowMs: number): Promise<HealthStatus> {
  const row = await db.prepare("SELECT checked_at, report FROM health_report WHERE id = 1").first<{ checked_at: string; report: string }>();
  if (!row) return { status: "stale", checked_at: null };
  const r = JSON.parse(row.report) as Partial<HealthReport>;
  // A row holding only alert state (written by a check that failed) is no report.
  if (![r.overdue, r.stuck, r.drift, r.errors].every(Array.isArray)) return { status: "stale", checked_at: row.checked_at };
  // emailLimited is newer than the first reports: absent counts as none.
  const counts = {
    overdue: r.overdue!.length,
    stuck: r.stuck!.length,
    email_limited: Array.isArray(r.emailLimited) ? r.emailLimited.length : 0,
    drift: r.drift!.length,
    errors: r.errors!.length,
  };
  const at = Date.parse(row.checked_at);
  const stale = Number.isNaN(at) || nowMs - at > STALE_MS;
  return { status: stale ? "stale" : findings(r as HealthReport) ? "degraded" : "healthy", checked_at: row.checked_at, ...counts };
}

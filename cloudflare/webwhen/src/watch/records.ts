// The run's records in D1, as backend scheduler/activities.py and job.py write
// them in Postgres: one task_executions row per run (reused across its
// retries), the task's last_known_state and last_execution_id, and the result
// JSON in AgentExecutionResult's shape.

import type { RunRecord } from "../agent/prompt";
import type { ActivityStep } from "../agent/verdict";
import { d1Time, parseTime } from "./time";

export interface TaskForRun {
  userId: string;
  name: string;
  searchQuery: string;
  condition: string | null;
  lastKnownState: string | null;
  connectors: string[];
  // The watch's notes from before the move (tasks.agent_notes), or null.
  agentNotes: string | null;
}

/** task_executions.result, as AgentExecutionResult.model_dump_json() writes it. */
export interface StoredResult {
  evidence: string;
  notification: string | null;
  confidence: number;
  next_run: string | null;
  grounding_sources: { url: string; title: string }[];
  activity: ActivityStep[] | null;
}

export interface RunFailure {
  executionId: string;
  status: "retrying" | "failed";
  message: string;
  internal: string;
  category: string;
  retryCount: number;
  nowMs: number;
}

/** A run whose result is already recorded: what its delivery and next wake need. */
export interface FinishedRun {
  notification: string | null;
  nextRun: string | null;
  userId: string;
}

export interface RunRecords {
  /**
   * The run's row: a new pending one, or the given one (a retry) reset to
   * running. A given row that already succeeded is returned as finished and
   * left as it is; a given row that is gone is replaced by a new one.
   */
  openExecution(taskId: string, executionId: string | null, nowMs: number): Promise<{ executionId: string; finished: FinishedRun | null }>;
  loadTask(taskId: string): Promise<TaskForRun | null>;
  /** The last successful runs, most recent first. Empty on a read error: history is supplementary. */
  history(taskId: string, limit: number): Promise<RunRecord[]>;
  /** The latest notification sent, however many runs ago. */
  lastNotification(taskId: string): Promise<{ text: string; at: string | null } | null>;
  recordSuccess(taskId: string, executionId: string, result: StoredResult, nowMs: number): Promise<void>;
  /** Rename from the default name only. False when the name is taken or already changed. */
  rename(taskId: string, from: string, to: string): Promise<boolean>;
  /** Merge keys into the result JSON. Logs and returns on error, as Python's _merge_execution_result does. */
  mergeResult(executionId: string, patch: Record<string, unknown>): Promise<void>;
  recordFailure(f: RunFailure): Promise<void>;
  /**
   * Open a pending row for a manual run, as Python's start_task_execution: a
   * running or pending row refuses it (null), unless force cancels that row.
   * The new run starts at the latest row's retry count.
   */
  /** The run's outcome when its row already holds a success, else null. */
  finishedRun(taskId: string, executionId: string): Promise<FinishedRun | null>;
  startManual(taskId: string, force: boolean, nowMs: number): Promise<{ executionId: string; retryCount: number } | null>;
}

/** A D1 time as Python's datetime.isoformat() writes it: +00:00, microseconds only when nonzero. */
export function pyIsoFromD1(value: string | null): string | null {
  if (!value) return null;
  const micros = value.slice(20, 26);
  return `${value.slice(0, 19)}${micros === "000000" ? "" : `.${micros}`}+00:00`;
}

const ISO_PARTS = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

/**
 * next_run as Python stores it: datetime.isoformat() of _parse_next_run's
 * value. The agent's offset is kept (a value without one is UTC), and
 * microseconds appear only when nonzero. Null where the time does not parse.
 */
export function pyIsoformat(value: string): string | null {
  if (parseTime(value) === null) return null;
  const m = ISO_PARTS.exec(value.trim());
  if (!m) return null;
  const [, date, h = "00", mi = "00", sec = "00", frac, off] = m;
  const micros = frac ? frac.padEnd(6, "0") : "";
  let offset = "+00:00";
  if (off && off.toUpperCase() !== "Z") {
    const digits = off.slice(1).replace(":", "");
    offset = `${off[0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || "00"}`;
  }
  return `${date}T${h}:${mi}:${sec}${micros && Number(micros) !== 0 ? `.${micros}` : ""}${offset}`;
}

/** urlparse(url).netloc, or the URL itself when it has none, as the backend titles sources. */
export function netloc(url: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url)?.[1] || url;
}

function parseJson<T>(raw: string | null, fallback: T, check: (v: unknown) => boolean): T {
  if (raw === null) return fallback;
  try {
    const v = JSON.parse(raw) as unknown;
    return check(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);

/** last_known_state as the run sees it: the evidence text, or the JSON as written. */
export function knownState(raw: string | null): string | null {
  if (raw === null) return null;
  const v = parseJson<Record<string, unknown> | null>(raw, null, isObject);
  if (v && typeof v.evidence === "string") return v.evidence;
  return raw;
}

interface RunRow {
  status: string;
  notification: string | null;
  result: string | null;
  user_id: string;
}

function finishedOf(row: RunRow | null): FinishedRun | null {
  if (row?.status !== "success") return null;
  const result = parseJson<Record<string, unknown>>(row.result, {}, isObject);
  const nextRun = typeof result.next_run === "string" ? result.next_run : null;
  return { notification: row.notification, nextRun, userId: row.user_id };
}

export class D1RunRecords implements RunRecords {
  constructor(private readonly db: D1Database) {}

  async finishedRun(taskId: string, executionId: string): Promise<FinishedRun | null> {
    return finishedOf(await this.runRow(taskId, executionId));
  }

  private runRow(taskId: string, executionId: string) {
    return this.db
      .prepare(
        `SELECT e.status, e.notification, e.result, t.user_id FROM task_executions e JOIN tasks t ON t.id = e.task_id
         WHERE e.id = ? AND e.task_id = ?`,
      )
      .bind(executionId, taskId)
      .first<RunRow>();
  }

  async startManual(taskId: string, force: boolean, nowMs: number): Promise<{ executionId: string; retryCount: number } | null> {
    const open = await this.db
      .prepare("SELECT id FROM task_executions WHERE task_id = ? AND status IN ('running', 'pending')")
      .bind(taskId)
      .all<{ id: string }>();
    if (open.results.length > 0 && !force) return null;
    const previous = await this.db
      .prepare("SELECT retry_count FROM task_executions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1")
      .bind(taskId)
      .first<number>("retry_count");
    const executionId = crypto.randomUUID();
    const now = d1Time(nowMs);
    await this.db.batch([
      ...open.results.map((r) =>
        this.db
          .prepare(
            `UPDATE task_executions SET status = 'cancelled', error_message = 'Execution cancelled by manual force run',
               internal_error = 'Force override triggered from admin/manual execution', completed_at = ?
             WHERE id = ? AND status IN ('running', 'pending')`,
          )
          .bind(now, r.id),
      ),
      this.db
        .prepare("INSERT INTO task_executions (id, task_id, status, started_at, created_at) VALUES (?, ?, 'pending', ?, ?)")
        .bind(executionId, taskId, now, now),
    ]);
    return { executionId, retryCount: previous ?? 0 };
  }

  async openExecution(taskId: string, executionId: string | null, nowMs: number): Promise<{ executionId: string; finished: FinishedRun | null }> {
    let id = executionId;
    if (id !== null) {
      const row = await this.runRow(taskId, id);
      const finished = finishedOf(row);
      if (finished) return { executionId: id, finished };
      if (!row) {
        // Deleted meanwhile (an admin reset): start a new row.
        console.warn(JSON.stringify({ event: "watch_execution_gone", taskId, executionId: id }));
        id = null;
      }
    }
    if (id === null) {
      id = crypto.randomUUID();
      await this.db
        .prepare("INSERT INTO task_executions (id, task_id, status, started_at, created_at) VALUES (?, ?, 'pending', ?, ?)")
        .bind(id, taskId, d1Time(nowMs), d1Time(nowMs))
        .run();
    }
    // A running row is clean: a retry clears what its failed attempt left.
    await this.db
      .prepare(
        `UPDATE task_executions SET status = 'running', error_message = NULL, internal_error = NULL,
           error_category = NULL, completed_at = NULL, result = '{}' WHERE id = ?`,
      )
      .bind(id)
      .run();
    return { executionId: id, finished: null };
  }

  async loadTask(taskId: string): Promise<TaskForRun | null> {
    const row = await this.db
      .prepare("SELECT user_id, name, search_query, condition_description, last_known_state, attached_connector_slugs, agent_notes FROM tasks WHERE id = ?")
      .bind(taskId)
      .first<{
        user_id: string;
        name: string;
        search_query: string | null;
        condition_description: string | null;
        last_known_state: string | null;
        attached_connector_slugs: string;
        agent_notes: string | null;
      }>();
    if (!row) return null;
    return {
      userId: row.user_id,
      name: row.name,
      searchQuery: row.search_query ?? "",
      condition: row.condition_description,
      lastKnownState: knownState(row.last_known_state),
      connectors: parseJson<string[]>(row.attached_connector_slugs, [], Array.isArray),
      agentNotes: row.agent_notes?.trim() || null,
    };
  }

  async history(taskId: string, limit: number): Promise<RunRecord[]> {
    try {
      const { results } = await this.db
        .prepare(
          `SELECT completed_at, result, notification, grounding_sources FROM task_executions
           WHERE task_id = ? AND status = 'success' ORDER BY completed_at DESC LIMIT ?`,
        )
        .bind(taskId, limit)
        .all<{ completed_at: string | null; result: string | null; notification: string | null; grounding_sources: string | null }>();
      return results.map((r) => {
        const result = parseJson<Record<string, unknown>>(r.result, {}, isObject);
        const sources = parseJson<unknown[]>(r.grounding_sources, [], Array.isArray);
        return {
          completedAt: pyIsoFromD1(r.completed_at),
          confidence: typeof result.confidence === "number" ? result.confidence : null,
          notification: r.notification,
          evidence: typeof result.evidence === "string" ? result.evidence : "",
          sources: sources
            .map((s) => (typeof s === "string" ? s : isObject(s) ? (s as { url?: unknown }).url : null))
            .filter((u): u is string => typeof u === "string" && u !== ""),
        };
      });
    } catch (e) {
      console.warn(JSON.stringify({ event: "watch_history_unreadable", taskId, error: String(e) }));
      return [];
    }
  }

  async lastNotification(taskId: string): Promise<{ text: string; at: string | null } | null> {
    const row = await this.db
      .prepare(
        `SELECT notification, completed_at FROM task_executions
         WHERE task_id = ? AND status = 'success' AND notification IS NOT NULL ORDER BY completed_at DESC LIMIT 1`,
      )
      .bind(taskId)
      .first<{ notification: string; completed_at: string | null }>();
    return row ? { text: row.notification, at: pyIsoFromD1(row.completed_at) } : null;
  }

  async recordSuccess(taskId: string, executionId: string, result: StoredResult, nowMs: number): Promise<void> {
    const now = d1Time(nowMs);
    const state = result.evidence ? JSON.stringify({ evidence: result.evidence }) : null;
    await this.db.batch([
      this.db
        .prepare("UPDATE task_executions SET status = 'success', result = ?, completed_at = ?, notification = ?, grounding_sources = ? WHERE id = ?")
        .bind(JSON.stringify(result), now, result.notification, JSON.stringify(result.grounding_sources), executionId),
      this.db.prepare("UPDATE tasks SET last_known_state = ?, updated_at = ?, last_execution_id = ? WHERE id = ?").bind(state, now, executionId, taskId),
    ]);
  }

  async rename(taskId: string, from: string, to: string): Promise<boolean> {
    try {
      const r = await this.db.prepare("UPDATE tasks SET name = ? WHERE id = ? AND name = ?").bind(to, taskId, from).run();
      return r.meta.changes > 0;
    } catch (e) {
      // UNIQUE (user_id, name): the user already has a watch by that name.
      console.error(JSON.stringify({ event: "watch_rename_failed", taskId, error: String(e) }));
      return false;
    }
  }

  async mergeResult(executionId: string, patch: Record<string, unknown>): Promise<void> {
    try {
      await this.db
        .prepare("UPDATE task_executions SET result = json_patch(COALESCE(result, '{}'), ?) WHERE id = ?")
        .bind(JSON.stringify(patch), executionId)
        .run();
    } catch (e) {
      console.error(JSON.stringify({ event: "watch_result_merge_failed", executionId, keys: Object.keys(patch), error: String(e) }));
    }
  }

  async recordFailure(f: RunFailure): Promise<void> {
    await this.db
      .prepare(
        `UPDATE task_executions SET status = ?, error_message = ?, internal_error = ?, error_category = ?,
           retry_count = ?, completed_at = ? WHERE id = ?`,
      )
      .bind(f.status, f.message, f.internal.slice(0, 2000), f.category, f.retryCount, d1Time(f.nowMs), f.executionId)
      .run();
  }
}

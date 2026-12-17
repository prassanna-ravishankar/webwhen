// One Durable Object per watch (named by task id), on the stable Agent base
// class. It owns the watch's schedule; tasks.next_run in D1 is a mirror it
// writes.
//
// Rules:
// - Exactly one wake is armed at a time, and only the armed wake runs. A wake
//   that fires under any other schedule id (a duplicate alarm, a cancelled
//   wake, a retry of an old one) does nothing.
// - Before each turn the wake is replaced by a watchdog TURN_WATCHDOG_MS out,
//   for the same run. If the turn is cut off (eviction, deploy, crash), the
//   watchdog's alarm runs the run again; after MAX_CUT_OFFS it gives the run up
//   and arms now + 24 h. A finished turn replaces the watchdog with its next
//   run, so a watch is never without a wake.
// - A finished run is recorded before its next wake is armed, so a run is
//   never turned twice once it has finished.
// - The kill switch is read before each turn. While it is on, the watch
//   re-arms 5 minutes out, keeps the run's original due time, and does nothing.
// - Each turn is claimed with an active-state write of tasks.next_run, as the
//   Python scheduler claims it: a watch no longer active in D1 is stopped, with
//   no turn and no wake.

import { Agent, type Schedule } from "agents";

import type { JudgeResult } from "../agent/judge";
import type { RunState } from "../agent/prompt";
import { type DeliverParams, startDelivery } from "../deliver/workflow";
import { classifyError, retryDelayS, RunConfigError, shouldRetry, TurnDeadline, userMessage } from "./errors";
import { D1RunRecords, pyIso, type RunRecords, type StoredResult } from "./records";
import { D1WatchStore, type WatchStore } from "./store";
import { FALLBACK_MS, parseTime, resolveNextRun, seedWakeAt } from "./time";

// Longer than the 15-minute wall-clock limit on an alarm handler.
export const TURN_WATCHDOG_MS = 20 * 60_000;
export const MAX_CUT_OFFS = 3;
export const PAUSED_REARM_MS = 5 * 60_000;
export const MIN_RETRY_MS = 60_000;
// The turn's own deadline, well inside the 15-minute alarm limit.
export const TURN_BUDGET_MS = 10 * 60_000;
export const HISTORY_RUNS = 5;
const DEFAULT_NAME = "New Monitor";

// What a turn returns: the agent's next_run (null and past values fall back to
// +24 h, as today), or a retry time chosen from the error category.
export type TurnResult = { nextRun: string | null } | { retryAtMs: number };

export interface WakePayload {
  dueAtMs: number; // the run this wake is for
  atMs: number; // when it was armed to fire
}

interface Armed extends WakePayload {
  id: string;
}

interface InTurn {
  dueAtMs: number;
  attempts: number;
}

export interface WatchEnv {
  DB: D1Database;
  // One judge object per watch, named by task id (any WatchJudge class).
  JUDGE?: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): unknown };
  DELIVER?: Workflow<DeliverParams>;
}

/** The judge as the turn calls it: one run, from a fresh session. */
export interface Judge {
  judge(state: RunState): Promise<JudgeResult>;
}

/** What a turn uses outside this object. Tests replace any of it. */
export interface TurnPorts {
  records: RunRecords;
  judge(taskId: string): Judge;
  deliver(params: DeliverParams): Promise<void>;
}

// The current run, kept across its retries and cut-offs. `done` is set once
// its result is recorded: a rerun then only (re)starts delivery, which the
// execution id dedupes, and never judges or notifies a second time.
interface CurrentRun {
  executionId: string;
  retries: number;
  done?: { nextRun: string | null; notify: boolean; userId: string };
}

export class WatchAgent<E extends WatchEnv = WatchEnv> extends Agent<E> {
  private turning = false;

  protected store(): WatchStore {
    return new D1WatchStore(this.env.DB);
  }

  protected turnBudgetMs(): number {
    return TURN_BUDGET_MS;
  }

  protected turnPorts(): TurnPorts {
    const { JUDGE, DELIVER } = this.env;
    return {
      records: new D1RunRecords(this.env.DB),
      judge: (taskId) => {
        if (!JUDGE) throw new Error("agent task failed: no JUDGE binding");
        return JUDGE.get(JUDGE.idFromName(taskId)) as unknown as Judge;
      },
      deliver: async (params) => {
        if (!DELIVER) throw new Error("no DELIVER binding");
        await startDelivery(DELIVER, params);
      },
    };
  }

  // One run, as backend scheduler/job.py _execute runs it: open the execution
  // row, judge, record the result, start delivery when there is a
  // notification. A failure is recorded on the row and answered with a retry
  // time by its category, or, once retries are spent, the +24 h fallback.
  protected async turn(taskId: string, _dueAtMs: number): Promise<TurnResult> {
    const ports = this.turnPorts();
    const current = await this.ctx.storage.get<CurrentRun>("run");
    if (current?.done) return this.complete(ports, taskId, current);

    const retries = current?.retries ?? 0;
    const executionId = await ports.records.openExecution(taskId, current?.executionId ?? null, Date.now());
    await this.ctx.storage.put("run", { executionId, retries } satisfies CurrentRun);
    try {
      const task = await ports.records.loadTask(taskId);
      if (!task) throw new RunConfigError(`Task ${taskId} not found`);
      // Connector watches need the MCP client (plan, inventory row 24).
      if (task.connectors.length > 0) throw new RunConfigError("Connector watches are not supported on this runtime yet");
      const history = await ports.records.history(taskId, HISTORY_RUNS);
      const last = history.find((h) => h.notification);
      const state: RunState = {
        taskId,
        now: new Date().toISOString(),
        searchQuery: task.searchQuery,
        condition: task.condition,
        lastKnownState: task.lastKnownState,
        lastNotification: last ? { text: last.notification!, at: last.completedAt ?? "unknown" } : null,
        history,
      };
      const r = await withDeadline(ports.judge(taskId).judge(state), this.turnBudgetMs());
      const v = r.verdict;
      console.log(JSON.stringify({ event: "watch_judged", taskId, executionId, notify: v.notification !== null, salvage: r.salvage?.outcome ?? null, ...r.usage }));

      const nextRunMs = parseTime(v.next_run ?? null);
      const result: StoredResult = {
        evidence: v.evidence,
        notification: v.notification ?? null,
        confidence: v.confidence,
        next_run: nextRunMs === null ? null : pyIso(nextRunMs),
        grounding_sources: v.sources.map((url) => ({ url, title: hostOf(url) })),
        activity: r.activity,
      };
      await ports.records.recordSuccess(taskId, executionId, result, Date.now());
      if (v.topic && task.name === DEFAULT_NAME) await ports.records.rename(taskId, DEFAULT_NAME, v.topic);
      if (v.next_run == null) {
        // A null next_run never completes a watch; the audit trail keeps the request.
        await ports.records.mergeResult(executionId, { agent_requested_completion: true, completion_suppressed: true });
      }
      const done: CurrentRun = { executionId, retries, done: { nextRun: v.next_run ?? null, notify: result.notification !== null, userId: task.userId } };
      await this.ctx.storage.put("run", done);
      return this.complete(ports, taskId, done);
    } catch (e) {
      return this.failed(ports, taskId, executionId, retries, e);
    }
  }

  private async complete(ports: TurnPorts, taskId: string, run: CurrentRun): Promise<TurnResult> {
    const done = run.done!;
    if (done.notify) {
      try {
        await ports.deliver({ executionId: run.executionId, taskId, userId: done.userId });
      } catch (e) {
        console.error(JSON.stringify({ event: "watch_delivery_start_failed", taskId, executionId: run.executionId, error: String(e) }));
        await ports.records.mergeResult(run.executionId, { notification_failed: true }).catch(() => {});
      }
    }
    await this.ctx.storage.delete("run");
    return { nextRun: done.nextRun };
  }

  private async failed(ports: TurnPorts, taskId: string, executionId: string, retries: number, e: unknown): Promise<TurnResult> {
    const category = classifyError(e);
    const retry = shouldRetry(category, retries);
    console.error(JSON.stringify({ event: "watch_run_failed", taskId, executionId, category, retries, retry, error: String(e).slice(0, 500) }));
    await ports.records.recordFailure({
      executionId,
      status: retry ? "retrying" : "failed",
      message: userMessage(e, category),
      internal: String(e),
      category,
      retryCount: retries,
      nowMs: Date.now(),
    });
    if (!retry) {
      // FAILED, but the watch stays active: the next run is the fallback.
      await this.ctx.storage.delete("run");
      return { nextRun: null };
    }
    await this.ctx.storage.put("run", { executionId, retries: retries + 1 } satisfies CurrentRun);
    return { retryAtMs: Date.now() + retryDelayS(category, retries) * 1000 };
  }

  // Start the watch from a stored next_run: at creation, on resume, and when
  // seeding at cutover. Returns the time the wake is armed for.
  async seed(taskId: string, nextRun: string | null): Promise<number> {
    await this.ctx.storage.put("taskId", taskId);
    // A resumed watch starts a new execution, as the Python resume does.
    await this.ctx.storage.delete("run");
    const at = seedWakeAt(nextRun, Date.now());
    await this.arm(at, at);
    await this.mirror(taskId, at);
    return at;
  }

  // Pause, complete or delete: no wake stays armed.
  async stop(): Promise<void> {
    for (const s of await this.wakes()) await this.cancelSchedule(s.id);
    await this.ctx.storage.delete(["armed", "inTurn", "run"]);
  }

  // Armed wakes, for the health check. More or fewer than one is drift.
  async pendingWakes(): Promise<WakePayload[]> {
    return (await this.wakes()).map((s) => s.payload as WakePayload).sort((a, b) => a.atMs - b.atMs);
  }

  async wake(p: WakePayload, schedule: Schedule<WakePayload>): Promise<void> {
    const [taskId, armed, lastDueAtMs, inTurn] = await Promise.all([
      this.ctx.storage.get<string>("taskId"),
      this.ctx.storage.get<Armed>("armed"),
      this.ctx.storage.get<number>("lastDueAtMs"),
      this.ctx.storage.get<InTurn>("inTurn"),
    ]);
    if (!taskId || armed?.id !== schedule.id) return;
    if (lastDueAtMs !== undefined && p.dueAtMs <= lastDueAtMs) {
      // The armed wake is for a finished run: the run's successor was never
      // armed (cut off in finish). Arm it by the fallback rule.
      const at = Date.now() + FALLBACK_MS;
      await this.arm(at, at);
      await this.mirror(taskId, at);
      return;
    }
    if (this.turning) {
      // The watchdog fired while the turn is still running here: keep watching.
      await this.arm(Date.now() + TURN_WATCHDOG_MS, p.dueAtMs);
      return;
    }
    this.turning = true;
    try {
      const attempts = inTurn?.dueAtMs === p.dueAtMs ? inTurn.attempts : 0;
      if (attempts >= MAX_CUT_OFFS) {
        console.error(JSON.stringify({ event: "watch_run_abandoned", taskId, dueAtMs: p.dueAtMs, attempts }));
        await this.finish(taskId, p.dueAtMs, null);
        return;
      }
      await this.runDue(taskId, p.dueAtMs, attempts);
    } finally {
      this.turning = false;
    }
  }

  private async runDue(taskId: string, dueAtMs: number, attempts: number): Promise<void> {
    let paused: boolean;
    try {
      paused = await this.store().paused();
    } catch (e) {
      // D1 unreachable: try the same run again shortly.
      console.error(JSON.stringify({ event: "watch_wake_deferred", taskId, error: String(e) }));
      await this.arm(Date.now() + PAUSED_REARM_MS, dueAtMs);
      return;
    }
    if (paused) {
      // The mirror keeps the run's own due time; the health check expects this.
      await this.arm(Date.now() + PAUSED_REARM_MS, dueAtMs);
      return;
    }

    await this.ctx.storage.put("inTurn", { dueAtMs, attempts: attempts + 1 } satisfies InTurn);
    const watchdogAt = Date.now() + TURN_WATCHDOG_MS;
    await this.arm(watchdogAt, dueAtMs);
    // The claim: a watch paused, completed or deleted in D1 is stopped here,
    // without a turn.
    if (!(await this.mirror(taskId, watchdogAt))) return;

    let result: TurnResult | null = null;
    try {
      result = await this.turn(taskId, dueAtMs);
    } catch (e) {
      console.error(JSON.stringify({ event: "watch_turn_failed", taskId, error: String(e) }));
    }
    await this.finish(taskId, dueAtMs, result);
  }

  // Record the run as finished, then arm its successor. An eviction between
  // the two leaves the watchdog armed; it finds the run finished and arms the
  // successor at now + 24 h, without a second turn.
  private async finish(taskId: string, dueAtMs: number, result: TurnResult | null): Promise<void> {
    await this.ctx.storage.put("lastDueAtMs", dueAtMs);
    await this.ctx.storage.delete("inTurn");
    const now = Date.now();
    const next =
      result === null
        ? now + FALLBACK_MS
        : "retryAtMs" in result
          ? Math.max(result.retryAtMs, now + MIN_RETRY_MS)
          : resolveNextRun(result.nextRun, now);
    await this.arm(next, next);
    await this.mirror(taskId, next);
  }

  // Arm the one wake: schedule the new one, then cancel the rest. A crash in
  // between leaves two wakes, and only the armed one runs.
  private async arm(atMs: number, dueAtMs: number): Promise<void> {
    const payload: WakePayload = { dueAtMs, atMs };
    const fresh = await this.schedule(new Date(atMs), "wake", payload);
    await this.ctx.storage.put("armed", { id: fresh.id, ...payload } satisfies Armed);
    for (const s of await this.wakes()) if (s.id !== fresh.id) await this.cancelSchedule(s.id);
  }

  // The mirror is best effort: a failed write is drift the health check
  // reports. A watch paused or completed meanwhile is stopped here, as the
  // Python scheduler claims with an active-state UPDATE. Returns false then.
  private async mirror(taskId: string, atMs: number): Promise<boolean> {
    try {
      if (await this.store().mirrorNextRun(taskId, atMs)) return true;
      await this.stop();
      return false;
    } catch (e) {
      console.error(JSON.stringify({ event: "watch_mirror_failed", taskId, error: String(e) }));
      return true;
    }
  }

  private async wakes(): Promise<Schedule<unknown>[]> {
    return (await this.listSchedules()).filter((s) => s.callback === "wake");
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TurnDeadline(ms)), ms);
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

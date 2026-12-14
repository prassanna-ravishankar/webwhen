// One Durable Object per watch (named by task id), on the stable Agent base
// class. It owns the watch's schedule; tasks.next_run in D1 is a mirror it
// writes.
//
// Rules:
// - Exactly one wake is armed at a time, and only the armed wake runs. A wake
//   that fires under any other schedule id (a duplicate alarm, a cancelled
//   fallback, a retry of an old one) does nothing.
// - Before each turn, the wake is replaced by a fallback at now + 24 h, so a
//   watch is never left without a wake if the turn dies. A finished turn
//   replaces the fallback with its next run.
// - The kill switch is read before each turn. While it is on, the watch
//   re-arms 5 minutes out, keeps the run's original due time, and does nothing.
// - A turn that was cut off (eviction, deploy, crash) leaves a marker. The next
//   time the object starts it re-arms that run one minute out.
// - A watch that is no longer active in D1 is stopped: no turn, no wake.

import { Agent, type Schedule } from "agents";

import { D1WatchStore, type WatchStore } from "./store";
import { FALLBACK_MS, resolveNextRun, seedWakeAt } from "./time";

export const PAUSED_REARM_MS = 5 * 60_000;
export const RECOVERY_MS = 60_000;
export const MIN_RETRY_MS = 60_000;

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

export interface WatchEnv {
  DB: D1Database;
}

export class WatchAgent<E extends WatchEnv = WatchEnv> extends Agent<E> {
  private turning = false;

  protected store(): WatchStore {
    return new D1WatchStore(this.env.DB);
  }

  // Stub: the agent turn (Think, or the Agent base with an AI SDK loop) is
  // built in Phase 3 and replaces this.
  protected async turn(_taskId: string, _dueAtMs: number): Promise<TurnResult> {
    return { nextRun: null };
  }

  async onStart(): Promise<void> {
    const cut = await this.ctx.storage.get<{ dueAtMs: number }>("inTurn");
    if (!cut) return;
    // This object was just constructed, so no turn is running in it: the
    // marker belongs to a turn that was cut off.
    await this.ctx.storage.delete("inTurn");
    const taskId = await this.ctx.storage.get<string>("taskId");
    const at = Date.now() + RECOVERY_MS;
    await this.arm(at, cut.dueAtMs);
    if (taskId) await this.mirror(taskId, at);
  }

  // Start the watch from a stored next_run: at creation, on resume, and when
  // seeding at cutover. Returns the time the wake is armed for.
  async seed(taskId: string, nextRun: string | null): Promise<number> {
    await this.ctx.storage.put("taskId", taskId);
    const at = seedWakeAt(nextRun, Date.now());
    await this.arm(at, at);
    await this.mirror(taskId, at);
    return at;
  }

  // Pause, complete or delete: no wake stays armed.
  async stop(): Promise<void> {
    for (const s of await this.wakes()) await this.cancelSchedule(s.id);
    await this.ctx.storage.delete(["armed", "inTurn"]);
  }

  // Armed wake times, for the health check. More or fewer than one is drift.
  async pendingWakes(): Promise<number[]> {
    return (await this.wakes()).map((s) => (s.payload as WakePayload).atMs).sort((a, b) => a - b);
  }

  async wake(p: WakePayload, schedule: Schedule<WakePayload>): Promise<void> {
    const [taskId, armed, lastDueAtMs] = await Promise.all([
      this.ctx.storage.get<string>("taskId"),
      this.ctx.storage.get<Armed>("armed"),
      this.ctx.storage.get<number>("lastDueAtMs"),
    ]);
    if (!taskId || armed?.id !== schedule.id) return;
    if (this.turning || (lastDueAtMs !== undefined && p.dueAtMs <= lastDueAtMs)) return;
    this.turning = true;
    try {
      await this.runDue(taskId, p.dueAtMs);
    } finally {
      this.turning = false;
    }
  }

  private async runDue(taskId: string, dueAtMs: number): Promise<void> {
    const store = this.store();
    let paused: boolean;
    let state: Awaited<ReturnType<WatchStore["watchState"]>>;
    try {
      [paused, state] = await Promise.all([store.paused(), store.watchState(taskId)]);
    } catch (e) {
      // D1 unreachable: try the same run again shortly.
      console.error(JSON.stringify({ event: "watch_wake_deferred", taskId, error: String(e) }));
      await this.arm(Date.now() + PAUSED_REARM_MS, dueAtMs);
      return;
    }
    if (state !== "active") {
      await this.stop();
      return;
    }
    if (paused) {
      // The mirror keeps the run's own due time; the health check reads the
      // kill switch and expects this.
      await this.arm(Date.now() + PAUSED_REARM_MS, dueAtMs);
      return;
    }

    const fallbackAt = Date.now() + FALLBACK_MS;
    await this.ctx.storage.put("inTurn", { dueAtMs, startedAtMs: Date.now() });
    await this.arm(fallbackAt, fallbackAt);
    await this.mirror(taskId, fallbackAt);

    let result: TurnResult | null = null;
    try {
      result = await this.turn(taskId, dueAtMs);
    } catch (e) {
      // The fallback stays armed.
      console.error(JSON.stringify({ event: "watch_turn_failed", taskId, error: String(e) }));
    }
    if (result) {
      const now = Date.now();
      const next = "retryAtMs" in result ? Math.max(result.retryAtMs, now + MIN_RETRY_MS) : resolveNextRun(result.nextRun, now);
      await this.arm(next, next);
      await this.mirror(taskId, next);
    }
    await this.ctx.storage.put("lastDueAtMs", dueAtMs);
    await this.ctx.storage.delete("inTurn");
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
  // Python scheduler re-checks state after scheduling.
  private async mirror(taskId: string, atMs: number): Promise<void> {
    try {
      if (!(await this.store().mirrorNextRun(taskId, atMs))) await this.stop();
    } catch (e) {
      console.error(JSON.stringify({ event: "watch_mirror_failed", taskId, error: String(e) }));
    }
  }

  private async wakes(): Promise<Schedule<unknown>[]> {
    return (await this.listSchedules()).filter((s) => s.callback === "wake");
  }
}

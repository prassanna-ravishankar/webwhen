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

import { D1WatchStore, type WatchStore } from "./store";
import { FALLBACK_MS, resolveNextRun, seedWakeAt } from "./time";

// Longer than the 15-minute wall-clock limit on an alarm handler.
export const TURN_WATCHDOG_MS = 20 * 60_000;
export const MAX_CUT_OFFS = 3;
export const PAUSED_REARM_MS = 5 * 60_000;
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

interface InTurn {
  dueAtMs: number;
  attempts: number;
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

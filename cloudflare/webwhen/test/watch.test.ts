import { abortAllDurableObjects, applyD1Migrations, evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_CUT_OFFS, PAUSED_REARM_MS, TURN_WATCHDOG_MS } from "../src/watch/agent";
import { ALERT_MIN_GAP_MS, ALERT_REPEAT_MS, alertCheckFailed, alertDue, alertKey, alertFor, checkHealth, healthStatus, STALE_MS } from "../src/watch/health";
import { seedIfRequested } from "../src/watch/seed";
import { d1Time, FALLBACK_MS, HOUR_MS, parseTime, resolveNextRun, seedWakeAt } from "../src/watch/time";
import type { Env, TurnStep } from "./entry";

const E = env as unknown as Env;
// Ahead of the real clock: workerd fires a real alarm once its (real) time
// passes, so a past epoch would race the test. Only runDurableObjectAlarm
// fires these.
const T0 = Date.parse("2030-01-07T09:00:00.000Z");

let counter = 0;
function uuid(prefix: string): string {
  counter++;
  return `${prefix}000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
}

async function addWatch(opts: { state?: string; nextRun?: string | null } = {}): Promise<string> {
  const userId = uuid("bb");
  const taskId = uuid("aa");
  await E.DB.batch([
    E.DB.prepare("INSERT INTO users (id, clerk_user_id, email) VALUES (?, ?, ?)").bind(userId, `clerk_${userId}`, `${userId}@example.test`),
    E.DB.prepare("INSERT INTO tasks (id, user_id, name, state, next_run) VALUES (?, ?, 'Synthetic watch', ?, ?)").bind(
      taskId,
      userId,
      opts.state ?? "active",
      opts.nextRun ?? null,
    ),
  ]);
  return taskId;
}

const watch = (taskId: string) => getAgentByName(E.WATCH, taskId);

async function setPaused(on: boolean): Promise<void> {
  await E.DB.prepare("UPDATE runtime_flags SET enabled = ? WHERE name = 'watches_paused'").bind(on ? 1 : 0).run();
}

async function mirror(taskId: string): Promise<number | null> {
  const row = await E.DB.prepare("SELECT next_run FROM tasks WHERE id = ?").bind(taskId).first<{ next_run: string | null }>();
  return parseTime(row?.next_run);
}

// Poll on real timers (only Date is faked).
async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
}

function setNow(ms: number): void {
  vi.setSystemTime(ms);
}

async function wakesAt(stub: Awaited<ReturnType<typeof watch>>): Promise<number[]> {
  return (await stub.pendingWakes()).map((w) => w.atMs);
}

// Seed a watch due at `dueAt` with a scripted turn.
async function seeded(dueAt: number, steps: TurnStep[] = []) {
  const taskId = await addWatch();
  const stub = await watch(taskId);
  await stub.script(steps);
  await stub.seed(taskId, d1Time(dueAt));
  return { taskId, stub };
}

// The scheduler fires whatever is due at the current (fake) time.
async function fireAt(stub: Awaited<ReturnType<typeof watch>>, ms: number): Promise<void> {
  setNow(ms);
  await runDurableObjectAlarm(stub);
}

beforeAll(async () => {
  await applyD1Migrations(E.DB, E.TEST_MIGRATIONS);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setNow(T0);
  await setPaused(false);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("time rules (Python parity)", () => {
  it("parses next_run as _parse_next_run does", () => {
    const at = Date.parse("2026-12-15T10:00:00Z");
    expect(at).toBe(1797328800000);
    expect(parseTime("2026-12-15T10:00:00Z")).toBe(at);
    expect(parseTime("2026-12-15T10:00:00+00:00")).toBe(at);
    expect(parseTime("2026-12-15T11:00:00+01:00")).toBe(at);
    expect(parseTime("2026-12-15T10:00:00")).toBe(at); // no offset: UTC
    expect(parseTime("2026-12-15 10:00:00")).toBe(at);
    expect(parseTime("2026-12-15T10:00:00.123456Z")).toBe(at + 123);
    expect(parseTime("  2026-12-15T10:00:00Z ")).toBe(at);
    expect(parseTime("2026-12-15T10:00:00+00")).toBe(at);
    expect(parseTime("2026-12-15")).toBe(Date.parse("2026-12-15T00:00:00Z"));
    // Rejected by datetime.fromisoformat, accepted by Date.parse.
    for (const bad of [null, "", "   ", "tomorrow", "2026-13-45T99:00:00Z", "2027", "1", "December 20, 2026", "2026-02-30T10:00:00Z"]) {
      expect(parseTime(bad)).toBeNull();
    }
  });

  it("resolves next_run as _resolve_next_run does: past, null and garbage become +24 h", () => {
    expect(resolveNextRun(d1Time(T0 + HOUR_MS), T0)).toBe(T0 + HOUR_MS);
    for (const v of [null, d1Time(T0), d1Time(T0 - 1), "soon"]) expect(resolveNextRun(v, T0)).toBe(T0 + FALLBACK_MS);
  });

  it("seeds a past or missing next_run 60-600 s out", () => {
    expect(seedWakeAt(d1Time(T0 + HOUR_MS), T0)).toBe(T0 + HOUR_MS);
    expect(seedWakeAt(null, T0, () => 0)).toBe(T0 + 60_000);
    expect(seedWakeAt(d1Time(T0 - HOUR_MS), T0, () => 0.999999)).toBeLessThanOrEqual(T0 + 600_000);
  });

  it("writes D1's fixed-width microsecond format", () => {
    expect(d1Time(Date.parse("2026-12-15T10:00:00.123Z"))).toBe("2026-12-15T10:00:00.123000Z");
  });
});

describe("watch runtime", () => {
  it("seeding arms one wake and mirrors it; a past next_run is armed 60-600 s out", async () => {
    const { taskId, stub } = await seeded(T0 + HOUR_MS);
    expect(await wakesAt(stub)).toEqual([T0 + HOUR_MS]);
    expect(await mirror(taskId)).toBe(T0 + HOUR_MS);

    const late = await addWatch();
    const at = await (await watch(late)).seed(late, d1Time(T0 - HOUR_MS));
    expect(at - T0).toBeGreaterThanOrEqual(60_000);
    expect(at - T0).toBeLessThanOrEqual(600_000);
    expect(await mirror(late)).toBe(at);
  });

  it("a due wake runs one turn, then arms and mirrors the agent's next run", async () => {
    const next = T0 + 3 * HOUR_MS;
    const { taskId, stub } = await seeded(T0 + HOUR_MS, [{ nextRun: new Date(next).toISOString() }]);
    await fireAt(stub, T0 + HOUR_MS - 5_000);
    expect(await stub.turns()).toEqual([]); // not due yet
    await fireAt(stub, T0 + HOUR_MS);
    expect(await stub.turns()).toEqual([{ dueAtMs: T0 + HOUR_MS, startedAtMs: T0 + HOUR_MS }]);
    expect(await wakesAt(stub)).toEqual([next]);
    expect(await mirror(taskId)).toBe(next);
  });

  it("next_run null, past or unparseable falls back to +24 h; a retry time is kept", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due, [{ nextRun: null }, { nextRun: d1Time(T0) }, { nextRun: "next week" }, { retryAtMs: 0 }]);
    let at = due;
    for (let i = 0; i < 3; i++) {
      await fireAt(stub, at);
      expect(await wakesAt(stub)).toEqual([at + FALLBACK_MS]);
      at += FALLBACK_MS;
    }
    // A retry time in the past is pushed to the minimum retry delay.
    await fireAt(stub, at);
    expect(await wakesAt(stub)).toEqual([at + 60_000]);
    expect(await mirror(taskId)).toBe(at + 60_000);
    expect((await stub.turns()).length).toBe(4);
  });

  it("a turn that throws leaves the +24 h fallback armed", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due, ["throw"]);
    await fireAt(stub, due);
    expect(await wakesAt(stub)).toEqual([due + FALLBACK_MS]);
    expect(await mirror(taskId)).toBe(due + FALLBACK_MS);
  });

  // Fire the due wake with a turn that hangs, then cut the object off.
  async function cutOff(stub: Awaited<ReturnType<typeof watch>>, at: number, turnsBefore: number): Promise<void> {
    setNow(at);
    const firing = runDurableObjectAlarm(stub).catch(() => "aborted");
    await until(async () => (await stub.turns()).length === turnsBefore + 1);
    await abortAllDurableObjects();
    await firing;
  }

  it("eviction mid-turn: the watchdog armed before the turn runs the run again", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due, ["hang", { nextRun: null }]);
    setNow(due);
    const firing = runDurableObjectAlarm(stub).catch(() => "aborted");
    await until(async () => (await stub.turns()).length === 1);
    // While the turn runs, the watch holds the watchdog, for the same run.
    expect(await stub.pendingWakes()).toEqual([{ atMs: due + TURN_WATCHDOG_MS, dueAtMs: due }]);
    expect(await mirror(taskId)).toBe(due + TURN_WATCHDOG_MS);
    await abortAllDurableObjects();
    await firing;

    // Nothing touches the object until the watchdog's own alarm.
    const after = await watch(taskId);
    await fireAt(after, due + TURN_WATCHDOG_MS);
    expect((await after.turns()).map((t) => t.dueAtMs)).toEqual([due, due]);
    expect(await wakesAt(after)).toEqual([due + TURN_WATCHDOG_MS + FALLBACK_MS]);
    await fireAt(after, due + TURN_WATCHDOG_MS + FALLBACK_MS);
    expect((await after.turns()).length).toBe(3);
  });

  it("a run cut off three times is given up, and the watch waits 24 h", async () => {
    const due = T0 + HOUR_MS;
    const { taskId } = await seeded(due, ["hang", "hang", "hang"]);
    let at = due;
    for (let i = 0; i < MAX_CUT_OFFS; i++) {
      await cutOff(await watch(taskId), at, i);
      at += TURN_WATCHDOG_MS;
    }
    const after = await watch(taskId);
    await fireAt(after, at);
    expect((await after.turns()).length).toBe(MAX_CUT_OFFS);
    expect(await wakesAt(after)).toEqual([at + FALLBACK_MS]);
    expect(await mirror(taskId)).toBe(at + FALLBACK_MS);
  });

  it("the watchdog firing while the turn still runs keeps watching", async () => {
    const due = T0 + HOUR_MS;
    const { stub } = await seeded(due, ["hang"]);
    setNow(due);
    const firing = runDurableObjectAlarm(stub).catch(() => "aborted");
    await until(async () => (await stub.turns()).length === 1);
    const watchdog = (await stub.armed())!;
    setNow(watchdog.atMs);
    await stub.deliver(watchdog, watchdog.id);
    expect(await stub.pendingWakes()).toEqual([{ atMs: watchdog.atMs + TURN_WATCHDOG_MS, dueAtMs: due }]);
    expect(await stub.turns()).toHaveLength(1);
    await abortAllDurableObjects();
    await firing;
  });

  it("cut off after the run finished but before its successor was armed: no second turn, a wake at +24 h", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due);
    await fireAt(stub, due);
    // Re-create that state on the next run: its watchdog armed, the run recorded.
    const next = due + FALLBACK_MS;
    await stub.script(["hang"]);
    await cutOff(stub, next, 1);
    const after = await watch(taskId);
    await after.cutAfterFinish();
    await fireAt(after, next + TURN_WATCHDOG_MS);
    expect(await after.turns()).toHaveLength(2);
    expect(await wakesAt(after)).toEqual([next + TURN_WATCHDOG_MS + FALLBACK_MS]);
  });

  it("a duplicate alarm runs no second turn", async () => {
    const due = T0 + HOUR_MS;
    const { stub } = await seeded(due, [{ nextRun: d1Time(due + HOUR_MS) }, { nextRun: d1Time(due + 2 * HOUR_MS) }]);
    const first = (await stub.armed())!;
    // A second schedule row for the same run.
    await stub.scheduleDuplicate({ dueAtMs: due, atMs: due });
    expect((await wakesAt(stub)).length).toBe(2);
    await fireAt(stub, due);
    expect(await stub.turns()).toHaveLength(1);
    expect(await wakesAt(stub)).toEqual([due + HOUR_MS]);

    // The same wake delivered again later, after its run finished.
    await stub.deliver({ dueAtMs: due, atMs: due }, first.id);
    expect(await stub.turns()).toHaveLength(1);

    // The armed wake delivered twice at once.
    const armed = (await stub.armed())!;
    setNow(due + HOUR_MS);
    await Promise.all([stub.deliver(armed, armed.id), stub.deliver(armed, armed.id)]);
    expect(await stub.turns()).toHaveLength(2);
    expect(await wakesAt(stub)).toEqual([due + 2 * HOUR_MS]);
  });

  it("a wake that was replaced does not run, even for a later run", async () => {
    const due = T0 + HOUR_MS;
    const { stub } = await seeded(due, [{ nextRun: d1Time(due + HOUR_MS) }]);
    // A stray wake for a later run, e.g. a fallback whose cancel raced its alarm.
    const stray = { dueAtMs: due + 2 * HOUR_MS, atMs: due + 2 * HOUR_MS };
    const strayId = await stub.scheduleDuplicate(stray);
    await fireAt(stub, due);
    expect(await wakesAt(stub)).toEqual([due + HOUR_MS]);
    setNow(stray.atMs);
    await stub.deliver(stray, strayId);
    expect(await stub.turns()).toHaveLength(1);
  });

  it("two deliveries of the armed wake while D1 is slow run one turn", async () => {
    const due = T0 + HOUR_MS;
    const { stub } = await seeded(due);
    await stub.setFaults({ storeDelayMs: 50 });
    const armed = (await stub.armed())!;
    setNow(due);
    await Promise.all([stub.deliver(armed, armed.id), stub.deliver(armed, armed.id)]);
    expect(await stub.turns()).toHaveLength(1);
    expect(await wakesAt(stub)).toEqual([due + FALLBACK_MS]);
  });

  it("a deploy with a wake pending: the wake survives the restart and runs once", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due);
    await evictDurableObject(stub);
    const after = await watch(taskId);
    expect(await wakesAt(after)).toEqual([due]);
    await fireAt(after, due);
    expect(await after.turns()).toHaveLength(1);
    expect(await wakesAt(after)).toEqual([due + FALLBACK_MS]);
  });

  it("kill switch on with wakes pending: no turn, re-armed every 5 minutes; off: each run happens once, for its own due time", async () => {
    const dueA = T0 + HOUR_MS;
    const dueB = T0 + HOUR_MS + 30_000;
    const a = await seeded(dueA);
    const b = await seeded(dueB);
    await setPaused(true);
    await fireAt(a.stub, dueB);
    await fireAt(b.stub, dueB);
    for (const w of [a, b]) {
      expect(await w.stub.turns()).toEqual([]);
      expect(await wakesAt(w.stub)).toEqual([dueB + PAUSED_REARM_MS]);
    }
    // The mirror keeps each run's own due time.
    expect(await mirror(a.taskId)).toBe(dueA);
    expect(await mirror(b.taskId)).toBe(dueB);
    // Still on at the next wake.
    await fireAt(a.stub, dueB + PAUSED_REARM_MS);
    expect(await a.stub.turns()).toEqual([]);
    expect((await a.stub.armed())?.dueAtMs).toBe(dueA);

    await setPaused(false);
    const resumed = dueB + 2 * PAUSED_REARM_MS;
    await fireAt(a.stub, resumed);
    await fireAt(b.stub, resumed);
    expect((await a.stub.turns()).map((t) => t.dueAtMs)).toEqual([dueA]);
    expect((await b.stub.turns()).map((t) => t.dueAtMs)).toEqual([dueB]);
    expect(await wakesAt(a.stub)).toEqual([resumed + FALLBACK_MS]);
  });

  it("a missing kill-switch flag counts as on", async () => {
    const { stub } = await seeded(T0 + HOUR_MS);
    await E.DB.prepare("DELETE FROM runtime_flags WHERE name = 'watches_paused'").run();
    try {
      await fireAt(stub, T0 + HOUR_MS);
      expect(await stub.turns()).toEqual([]);
    } finally {
      await E.DB.prepare("INSERT INTO runtime_flags (name, enabled) VALUES ('watches_paused', 0)").run();
    }
  });

  it.each(["paused", "completed", "deleted"])("a watch %s in D1 is stopped at its next wake: no turn, no wake", async (change) => {
    const { taskId, stub } = await seeded(T0 + HOUR_MS);
    const sql = change === "deleted" ? "DELETE FROM tasks WHERE id = ?" : `UPDATE tasks SET state = '${change}' WHERE id = ?`;
    await E.DB.prepare(sql).bind(taskId).run();
    await fireAt(stub, T0 + HOUR_MS);
    expect(await stub.turns()).toEqual([]);
    expect(await wakesAt(stub)).toEqual([]);
  });

  it("D1 unreachable at the wake: no turn, the same run is tried 5 minutes later", async () => {
    const due = T0 + HOUR_MS;
    const { stub } = await seeded(due);
    await stub.setFaults({ storeDown: true });
    await fireAt(stub, due);
    expect(await stub.turns()).toEqual([]);
    expect(await stub.armed()).toMatchObject({ dueAtMs: due, atMs: due + PAUSED_REARM_MS });
    await stub.setFaults({});
    await fireAt(stub, due + PAUSED_REARM_MS);
    expect((await stub.turns()).map((t) => t.dueAtMs)).toEqual([due]);
  });
});

describe("health cron", () => {
  it("reports overdue, stuck and drifted watches and repairs nothing", async () => {
    // A fresh database view: stop the watches earlier tests left active.
    await E.DB.prepare("UPDATE tasks SET state = 'completed'").run();
    const fine = await seeded(T0 + HOUR_MS);
    const drifted = await seeded(T0 + 2 * HOUR_MS);
    await E.DB.prepare("UPDATE tasks SET next_run = ? WHERE id = ?").bind(d1Time(T0 + 5 * HOUR_MS), drifted.taskId).run();
    const unarmed = await addWatch({ nextRun: d1Time(T0 - HOUR_MS) }); // never seeded
    const doubled = await seeded(T0 + 3 * HOUR_MS);
    await doubled.stub.scheduleDuplicate({ dueAtMs: T0 + 3 * HOUR_MS, atMs: T0 + 3 * HOUR_MS });
    const execution = uuid("cc");
    await E.DB.prepare("INSERT INTO task_executions (id, task_id, status, started_at) VALUES (?, ?, 'running', ?)")
      .bind(execution, fine.taskId, d1Time(T0 - HOUR_MS))
      .run();

    const report = await checkHealth(E as never, T0);
    expect(report).toMatchObject({ paused: false, active: 4, overdue: [unarmed], stuck: [execution] });
    // Kept for /health, as counts; stale once the cron stops reporting.
    expect(await healthStatus(E.DB, T0 + 60_000)).toEqual({ status: "degraded", checked_at: new Date(T0).toISOString(), overdue: 1, stuck: 1, email_limited: 0, drift: 3, errors: 0 });
    expect((await healthStatus(E.DB, T0 + STALE_MS + 1)).status).toBe("stale");
    expect(report.drift.map((d) => d.taskId).sort()).toEqual([drifted.taskId, unarmed, doubled.taskId].sort());

    // Nothing changed.
    expect(await mirror(drifted.taskId)).toBe(T0 + 5 * HOUR_MS);
    expect(await wakesAt(drifted.stub)).toEqual([T0 + 2 * HOUR_MS]);
    expect(await wakesAt((await watch(unarmed)))).toEqual([]);

    // An object that cannot be asked is reported; the rest of the report stands.
    await doubled.stub.setFaults({ pendingWakesFails: true });
    const partial = await checkHealth(E as never, T0);
    expect(partial.errors.map((e) => e.taskId)).toEqual([doubled.taskId]);
    expect(partial.drift.map((d) => d.taskId).sort()).toEqual([drifted.taskId, unarmed].sort());
    await doubled.stub.setFaults({});

    // With the kill switch on, a re-armed wake is not drift; a missing one is.
    await setPaused(true);
    await fireAt(fine.stub, T0 + HOUR_MS);
    const paused = await checkHealth(E as never, T0 + HOUR_MS);
    expect(paused.paused).toBe(true);
    expect(paused.drift.map((d) => d.taskId)).not.toContain(fine.taskId);
    expect(paused.drift.map((d) => d.taskId)).toContain(unarmed);
    // Every watch waits while the switch is on: nothing is overdue.
    const later = await checkHealth(E as never, T0 + 3 * HOUR_MS);
    expect(later.overdue).toEqual([]);
    // Turned off, the re-armed wake has not fired yet: still not drift.
    await setPaused(false);
    const resumed = await checkHealth(E as never, T0 + HOUR_MS + 60_000);
    expect(resumed.drift.map((d) => d.taskId)).not.toContain(fine.taskId);
    await E.DB.prepare("DELETE FROM task_executions WHERE id = ?").bind(execution).run();
  });
});

describe("seed request", () => {
  const request = () => E.DB.prepare("INSERT INTO runtime_flags (name, enabled) VALUES ('seed_requested', 1) ON CONFLICT (name) DO UPDATE SET enabled = 1").run();

  it("does nothing unless requested", async () => {
    const taskId = await addWatch({ nextRun: d1Time(T0 + HOUR_MS) });
    expect(await seedIfRequested(E as never)).toBeNull();
    expect(await wakesAt(await watch(taskId))).toEqual([]);
  });

  it("seeds active watches without a wake, once, and leaves armed and inactive ones", async () => {
    const fresh = await addWatch({ nextRun: d1Time(T0 + HOUR_MS) });
    const noNextRun = await addWatch({ nextRun: null });
    const paused = await addWatch({ state: "paused", nextRun: d1Time(T0 + HOUR_MS) });
    const { taskId: armed, stub: armedStub } = await seeded(T0 + 2 * HOUR_MS);
    await request();
    const r = (await seedIfRequested(E as never))!;
    expect(r.seeded).toEqual(expect.arrayContaining([fresh, noNextRun]));
    expect(r.skipped).toBeGreaterThanOrEqual(1);
    expect(r.seeded).not.toContain(armed);
    expect(r.seeded).not.toContain(paused);
    expect(r.errors).toEqual([]);
    expect(await wakesAt(await watch(fresh))).toEqual([T0 + HOUR_MS]);
    expect(await mirror(fresh)).toBe(T0 + HOUR_MS);
    // No next_run: a wake 1 to 10 min out, as seedWakeAt spreads them.
    const [w] = await wakesAt(await watch(noNextRun));
    expect(w).toBeGreaterThanOrEqual(T0 + 60_000);
    expect(w).toBeLessThan(T0 + 600_000);
    expect(await wakesAt(armedStub)).toEqual([T0 + 2 * HOUR_MS]);
    expect(await wakesAt(await watch(paused))).toEqual([]);
    // The flag is consumed: the next tick does nothing.
    expect(await seedIfRequested(E as never)).toBeNull();
    const flag = await E.DB.prepare("SELECT enabled FROM runtime_flags WHERE name = 'seed_requested'").first<{ enabled: number }>();
    expect(flag?.enabled).toBe(0);
  });

  it("arms the wake while the kill switch is on; the wake then defers", async () => {
    await setPaused(true);
    const taskId = await addWatch({ nextRun: d1Time(T0 + HOUR_MS) });
    await request();
    expect((await seedIfRequested(E as never))!.seeded).toContain(taskId);
    expect(await wakesAt(await watch(taskId))).toEqual([T0 + HOUR_MS]);
  });

  it("leaves a watch mid-turn alone: its watchdog stays the only wake", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due, ["hang"]);
    setNow(due);
    const firing = runDurableObjectAlarm(stub).catch(() => "aborted");
    await until(async () => (await stub.turns()).length === 1);
    await request();
    const r = (await seedIfRequested(E as never))!;
    expect(r.seeded).not.toContain(taskId);
    expect(await stub.pendingWakes()).toEqual([{ atMs: due + TURN_WATCHDOG_MS, dueAtMs: due }]);
    await abortAllDurableObjects();
    await firing;
  });

  it("leaves a watch waiting on a retry alone", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due, ["throw"]);
    await fireAt(stub, due);
    const before = await stub.pendingWakes();
    expect(before.length).toBe(1);
    await request();
    expect((await seedIfRequested(E as never))!.seeded).not.toContain(taskId);
    expect(await stub.pendingWakes()).toEqual(before);
  });

  it("asks again when the work fails", async () => {
    await request();
    const broken = { ...E, DB: E.DB, WATCH: { getByName: () => { throw new Error("boom"); }, idFromName: () => { throw new Error("boom"); } } };
    await addWatch({ nextRun: d1Time(T0 + HOUR_MS) });
    const r = (await seedIfRequested(broken as never))!;
    expect(r.errors.length).toBeGreaterThan(0);
    const flag = await E.DB.prepare("SELECT enabled FROM runtime_flags WHERE name = 'seed_requested'").first<{ enabled: number }>();
    expect(flag?.enabled).toBe(1);
    await seedIfRequested(E as never);
  });
});

describe("health alerts", () => {
  const sent: { subject: string; text: string; to: string; from: string }[] = [];
  const mailer = { send: async (m: (typeof sent)[number]) => void sent.push(m) };
  const env = (m: unknown = mailer, to: string | undefined = "ops@example.invalid") => ({ ...E, EMAIL: m, ALERT_TO: to }) as never;
  const state = () => E.DB.prepare("SELECT alert_key, alerted_at FROM health_report WHERE id = 1").first<{ alert_key: string; alerted_at: string | null }>();

  it("decides when to email: first at once; changes, resolves and repeats after their gaps", () => {
    const none = { key: "", atMs: 0 };
    const open = { key: "a", atMs: T0 };
    expect(alertDue("a", none, T0)).toBe(true);
    expect(alertDue("", none, T0)).toBe(false);
    expect(alertDue("a", open, T0 + ALERT_REPEAT_MS - 1)).toBe(false);
    expect(alertDue("a", open, T0 + ALERT_REPEAT_MS)).toBe(true);
    expect(alertDue("b", open, T0 + ALERT_MIN_GAP_MS - 1)).toBe(false);
    expect(alertDue("b", open, T0 + ALERT_MIN_GAP_MS)).toBe(true);
    expect(alertDue("", open, T0 + ALERT_MIN_GAP_MS - 1)).toBe(false);
    expect(alertDue("", open, T0 + ALERT_MIN_GAP_MS)).toBe(true);
  });

  it("finds condition emails the Email Sending limits refused in the last day, and no others", async () => {
    const taskId = await addWatch({ nextRun: d1Time(T0 + HOUR_MS) });
    const { user_id: userId } = (await E.DB.prepare("SELECT user_id FROM tasks WHERE id = ?").bind(taskId).first<{ user_id: string }>())!;
    const ex = [uuid("e1"), uuid("e2"), uuid("e3"), uuid("e4")];
    const send = (id: string, status: string, error: string | null, at: number) => [
      E.DB.prepare("INSERT INTO task_executions (id, task_id, status, started_at) VALUES (?, ?, 'success', ?)").bind(id, taskId, d1Time(at)),
      E.DB.prepare(
        "INSERT INTO notification_sends (user_id, task_id, recipient_email, notification_type, created_at, execution_id, status, error_message) VALUES (?, ?, 'r@example.test', 'email', ?, ?, ?, ?)",
      ).bind(userId, taskId, d1Time(at), id, status, error),
    ];
    await E.DB.batch([
      ...send(ex[0], "failed", "Email E_DAILY_LIMIT_EXCEEDED", T0 - HOUR_MS),
      ...send(ex[1], "failed", "Email E_RATE_LIMIT_EXCEEDED", T0 - 25 * HOUR_MS), // older than a day
      ...send(ex[2], "failed", "Email E_RECIPIENT_SUPPRESSED", T0 - HOUR_MS), // final, not a quota problem
      ...send(ex[3], "success", null, T0 - HOUR_MS),
    ]);
    const report = await checkHealth(env(), T0);
    expect(report.emailLimited).toEqual([ex[0]]);
    expect(alertKey(report)).toContain(ex[0]);
    expect(await healthStatus(E.DB, T0 + 60_000)).toMatchObject({ status: "degraded", email_limited: 1 });
    await E.DB.prepare("DELETE FROM notification_sends WHERE task_id = ?").bind(taskId).run();
  });

  it("an alert key without email findings is the same as before the finding existed; old reports count none", async () => {
    const base = { paused: false, active: 1, overdue: ["t1"], stuck: [], drift: [], errors: [] };
    expect(alertKey({ ...base, emailLimited: [] })).toBe(JSON.stringify({ overdue: ["t1"], stuck: [], drift: [], errors: [] }));
    await E.DB.prepare("INSERT INTO health_report (id, checked_at, report) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET checked_at = excluded.checked_at, report = excluded.report")
      .bind(new Date(T0).toISOString(), JSON.stringify({ ...base, overdue: [] }))
      .run();
    expect(await healthStatus(E.DB, T0 + 60_000)).toMatchObject({ status: "healthy", email_limited: 0 });
  });

  it("sends a finding, holds a flap, then resolves after the gap", async () => {
    sent.length = 0;
    await E.DB.prepare("DELETE FROM health_report").run();
    expect(await alertFor(env(), "k1", "webwhen health: 1 finding(s)", "stuck    execution x", T0)).toBe(true);
    expect(sent[0]).toMatchObject({ from: { email: "alerts@mail.webwhen.ai", name: "webwhen alerts" }, to: "ops@example.invalid", subject: "webwhen health: 1 finding(s)" });
    expect(await alertFor(env(), "", "webwhen health: resolved", "", T0 + 15 * 60_000)).toBe(false);
    expect(await alertFor(env(), "k1", "again", "", T0 + 30 * 60_000)).toBe(false);
    expect(await alertFor(env(), "", "webwhen health: resolved", "", T0 + ALERT_MIN_GAP_MS)).toBe(true);
    expect(sent.map((m) => m.subject)).toEqual(["webwhen health: 1 finding(s)", "webwhen health: resolved"]);
    expect(await state()).toEqual({ alert_key: "", alerted_at: new Date(T0 + ALERT_MIN_GAP_MS).toISOString() });
  });

  it("puts the state back when a send fails, so the next tick retries; without ALERT_TO it sends nothing", async () => {
    await E.DB.prepare("DELETE FROM health_report").run();
    let calls = 0;
    const failing = { send: async () => { calls++; throw new Error("E_RECIPIENT_PLAN_RESTRICTED"); } };
    await expect(alertFor(env(failing), "k1", "s", "t", T0)).rejects.toThrow();
    expect(await state()).toEqual({ alert_key: "", alerted_at: null });
    await expect(alertFor(env(failing), "k1", "s", "t", T0 + 15 * 60_000)).rejects.toThrow();
    expect(calls).toBe(2);
    expect(await alertFor(env(failing, ""), "k1", "s", "t", T0 + 30 * 60_000)).toBe(false);
    expect(calls).toBe(2);
  });

  it("alerts when the check itself fails, and /health then reads as stale", async () => {
    sent.length = 0;
    await E.DB.prepare("DELETE FROM health_report").run();
    await alertCheckFailed(env(), new Error("D1_ERROR: boom"), T0);
    expect(sent.map((m) => m.subject)).toEqual(["webwhen health: the check failed"]);
    expect(sent[0].text).toContain("D1_ERROR: boom");
    expect((await healthStatus(E.DB, T0)).status).toBe("stale");
  });

  it("a cron check with findings emails their ids", async () => {
    sent.length = 0;
    await E.DB.prepare("DELETE FROM health_report").run();
    const execution = crypto.randomUUID();
    const { taskId } = await seeded(T0 + HOUR_MS);
    await E.DB.prepare("INSERT INTO task_executions (id, task_id, status, started_at) VALUES (?, ?, 'running', ?)").bind(execution, taskId, d1Time(T0 - HOUR_MS)).run();
    await checkHealth(env(), T0);
    expect(sent.length).toBe(1);
    expect(sent[0].text).toContain(`stuck    execution ${execution}`);
    await E.DB.prepare("DELETE FROM task_executions WHERE id = ?").bind(execution).run();
  });
});

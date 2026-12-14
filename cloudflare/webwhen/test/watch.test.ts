import { abortAllDurableObjects, applyD1Migrations, evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PAUSED_REARM_MS, RECOVERY_MS } from "../src/watch/agent";
import { checkHealth } from "../src/watch/health";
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
    for (const bad of [null, "", "   ", "tomorrow", "2026-13-45T99:00:00Z"]) expect(parseTime(bad)).toBeNull();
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
    expect(await stub.pendingWakes()).toEqual([T0 + HOUR_MS]);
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
    expect(await stub.pendingWakes()).toEqual([next]);
    expect(await mirror(taskId)).toBe(next);
  });

  it("next_run null, past or unparseable falls back to +24 h; a retry time is kept", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due, [{ nextRun: null }, { nextRun: d1Time(T0) }, { nextRun: "next week" }, { retryAtMs: 0 }]);
    let at = due;
    for (let i = 0; i < 3; i++) {
      await fireAt(stub, at);
      expect(await stub.pendingWakes()).toEqual([at + FALLBACK_MS]);
      at += FALLBACK_MS;
    }
    // A retry time in the past is pushed to the minimum retry delay.
    await fireAt(stub, at);
    expect(await stub.pendingWakes()).toEqual([at + 60_000]);
    expect(await mirror(taskId)).toBe(at + 60_000);
    expect((await stub.turns()).length).toBe(4);
  });

  it("a turn that throws leaves the +24 h fallback armed", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due, ["throw"]);
    await fireAt(stub, due);
    expect(await stub.pendingWakes()).toEqual([due + FALLBACK_MS]);
    expect(await mirror(taskId)).toBe(due + FALLBACK_MS);
  });

  it("eviction mid-turn: the fallback is armed before the turn, and the cut-off run is re-armed a minute out", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due, ["hang", { nextRun: null }]);
    setNow(due);
    const firing = runDurableObjectAlarm(stub).catch(() => "aborted");
    await until(async () => (await stub.turns()).length === 1);
    // While the turn runs, the watch already holds the fallback.
    expect(await stub.pendingWakes()).toEqual([due + FALLBACK_MS]);
    expect(await mirror(taskId)).toBe(due + FALLBACK_MS);

    await abortAllDurableObjects();
    await firing;
    const restarted = await watch(taskId);
    // Starting again finds the cut-off turn and re-arms that run.
    expect(await restarted.pendingWakes()).toEqual([due + RECOVERY_MS]);
    expect(await mirror(taskId)).toBe(due + RECOVERY_MS);
    await fireAt(restarted, due + RECOVERY_MS);
    expect((await restarted.turns()).map((t) => t.dueAtMs)).toEqual([due, due]);
    expect(await restarted.pendingWakes()).toEqual([due + RECOVERY_MS + FALLBACK_MS]);
    // Nothing else is left to fire: the fallback from the cut-off turn is gone.
    await fireAt(restarted, due + 2 * FALLBACK_MS);
    expect((await restarted.turns()).length).toBe(3);
  });

  it("a duplicate alarm runs no second turn", async () => {
    const due = T0 + HOUR_MS;
    const { stub } = await seeded(due, [{ nextRun: d1Time(due + HOUR_MS) }, { nextRun: d1Time(due + 2 * HOUR_MS) }]);
    const first = (await stub.armed())!;
    // A second schedule row for the same run.
    await stub.scheduleDuplicate({ dueAtMs: due, atMs: due });
    expect((await stub.pendingWakes()).length).toBe(2);
    await fireAt(stub, due);
    expect(await stub.turns()).toHaveLength(1);
    expect(await stub.pendingWakes()).toEqual([due + HOUR_MS]);

    // The same wake delivered again later, after its run finished.
    await stub.deliver({ dueAtMs: due, atMs: due }, first.id);
    expect(await stub.turns()).toHaveLength(1);

    // The armed wake delivered twice at once.
    const armed = (await stub.armed())!;
    setNow(due + HOUR_MS);
    await Promise.all([stub.deliver(armed, armed.id), stub.deliver(armed, armed.id)]);
    expect(await stub.turns()).toHaveLength(2);
    expect(await stub.pendingWakes()).toEqual([due + 2 * HOUR_MS]);
  });

  it("a wake that was replaced does not run, even for a later run", async () => {
    const due = T0 + HOUR_MS;
    const { stub } = await seeded(due, [{ nextRun: d1Time(due + HOUR_MS) }]);
    // A stray wake for a later run, e.g. a fallback whose cancel raced its alarm.
    const stray = { dueAtMs: due + 2 * HOUR_MS, atMs: due + 2 * HOUR_MS };
    const strayId = await stub.scheduleDuplicate(stray);
    await fireAt(stub, due);
    expect(await stub.pendingWakes()).toEqual([due + HOUR_MS]);
    setNow(stray.atMs);
    await stub.deliver(stray, strayId);
    expect(await stub.turns()).toHaveLength(1);
  });

  it("two deliveries of the armed wake while D1 is slow run one turn", async () => {
    const due = T0 + HOUR_MS;
    const { stub } = await seeded(due);
    await stub.setStoreDelay(50);
    const armed = (await stub.armed())!;
    setNow(due);
    await Promise.all([stub.deliver(armed, armed.id), stub.deliver(armed, armed.id)]);
    expect(await stub.turns()).toHaveLength(1);
    expect(await stub.pendingWakes()).toEqual([due + FALLBACK_MS]);
  });

  it("a deploy with a wake pending: the wake survives the restart and runs once", async () => {
    const due = T0 + HOUR_MS;
    const { taskId, stub } = await seeded(due);
    await evictDurableObject(stub);
    const after = await watch(taskId);
    expect(await after.pendingWakes()).toEqual([due]);
    await fireAt(after, due);
    expect(await after.turns()).toHaveLength(1);
    expect(await after.pendingWakes()).toEqual([due + FALLBACK_MS]);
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
      expect(await w.stub.pendingWakes()).toEqual([dueB + PAUSED_REARM_MS]);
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
    expect(await a.stub.pendingWakes()).toEqual([resumed + FALLBACK_MS]);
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

  it("a watch paused in D1 is stopped at its next wake: no turn, no wake", async () => {
    const { taskId, stub } = await seeded(T0 + HOUR_MS);
    await E.DB.prepare("UPDATE tasks SET state = 'paused' WHERE id = ?").bind(taskId).run();
    await fireAt(stub, T0 + HOUR_MS);
    expect(await stub.turns()).toEqual([]);
    expect(await stub.pendingWakes()).toEqual([]);
  });

  it("D1 unreachable at the wake: no turn, the same run is tried 5 minutes later", async () => {
    const due = T0 + HOUR_MS;
    const { stub } = await seeded(due);
    await stub.setStoreDown(true);
    await fireAt(stub, due);
    expect(await stub.turns()).toEqual([]);
    expect(await stub.armed()).toMatchObject({ dueAtMs: due, atMs: due + PAUSED_REARM_MS });
    await stub.setStoreDown(false);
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
    expect(report.drift.map((d) => d.taskId).sort()).toEqual([drifted.taskId, unarmed, doubled.taskId].sort());

    // Nothing changed.
    expect(await mirror(drifted.taskId)).toBe(T0 + 5 * HOUR_MS);
    expect(await drifted.stub.pendingWakes()).toEqual([T0 + 2 * HOUR_MS]);
    expect(await (await watch(unarmed)).pendingWakes()).toEqual([]);

    // With the kill switch on, a re-armed wake is not drift; a missing one is.
    await setPaused(true);
    await fireAt(fine.stub, T0 + HOUR_MS);
    const paused = await checkHealth(E as never, T0 + HOUR_MS);
    expect(paused.paused).toBe(true);
    expect(paused.drift.map((d) => d.taskId)).not.toContain(fine.taskId);
    expect(paused.drift.map((d) => d.taskId)).toContain(unarmed);
    await E.DB.prepare("DELETE FROM task_executions WHERE id = ?").bind(execution).run();
  });
});

// The real turn: D1 records, the scripted judge and the Deliver Workflow (on
// FakeWorld), with faults. Synthetic data only.
import { abortAllDurableObjects, applyD1Migrations, introspectWorkflow, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_RETRY_MS, PAUSED_REARM_MS, TURN_WATCHDOG_MS } from "../src/watch/agent";
import { checkHealth } from "../src/watch/health";
import { classifyError, retryDelayS, shouldRetry } from "../src/watch/errors";
import { knownState, netloc, pyIsoformat, pyIsoFromD1 } from "../src/watch/records";
import { d1Time, FALLBACK_MS, HOUR_MS, parseTime } from "../src/watch/time";
import type { Env, State, WorldSetup } from "./entry";
import type { ModelStep } from "./judge-entry";

vi.setConfig({ testTimeout: 30_000 });

const E = env as unknown as Env;
const T0 = Date.parse("2030-02-04T09:00:00.000Z");
// Seeded ahead of now, so the wake is exactly the due time.
const DUE = T0 + 3_600_000;
const world = () => E.WORLD.get(E.WORLD.idFromName("world"));

let counter = 0;
const uuid = (prefix: string) => `${prefix}000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

async function addWatch(opts: { name?: string; connectors?: string[] } = {}): Promise<string> {
  const userId = uuid("cc");
  const taskId = uuid("dd");
  await E.DB.batch([
    E.DB.prepare("INSERT INTO users (id, clerk_user_id, email) VALUES (?, ?, ?)").bind(userId, `clerk_${userId}`, `${userId}@example.test`),
    E.DB.prepare(
      "INSERT INTO tasks (id, user_id, name, search_query, condition_description, state, attached_connector_slugs) VALUES (?, ?, ?, ?, ?, 'active', ?)",
    ).bind(taskId, userId, opts.name ?? "New Monitor", "Has the synthetic widget shipped?", "General availability", JSON.stringify(opts.connectors ?? [])),
  ]);
  return taskId;
}

const call = (name: string, input: Record<string, unknown>): ModelStep => ({ calls: [{ name, input }] });
const final = (over: Record<string, unknown> = {}): ModelStep =>
  call("final_result", { evidence: "Checked the maker's page.", sources: ["https://example.test/news"], confidence: 80, next_run: "2030-02-06T09:00:00Z", ...over });

async function start(steps: ModelStep[], opts: { name?: string; connectors?: string[] } = {}) {
  const taskId = await addWatch(opts);
  await E.JUDGE.get(E.JUDGE.idFromName(taskId)).script(steps);
  const stub = await getAgentByName(E.TURN, taskId);
  await stub.seed(taskId, d1Time(DUE));
  return { taskId, stub };
}

type Stub = Awaited<ReturnType<typeof start>>["stub"];

async function fireAt(stub: Stub, ms: number): Promise<void> {
  vi.setSystemTime(ms);
  await runDurableObjectAlarm(stub);
}

async function executions(taskId: string) {
  const { results } = await E.DB.prepare(
    "SELECT id, status, result, notification, grounding_sources, error_category, error_message, retry_count FROM task_executions WHERE task_id = ? ORDER BY created_at",
  )
    .bind(taskId)
    .all<{ id: string; status: string; result: string; notification: string | null; grounding_sources: string | null; error_category: string | null; error_message: string | null; retry_count: number }>();
  return results;
}

async function task(taskId: string) {
  return (await E.DB.prepare("SELECT name, last_known_state, last_execution_id, next_run FROM tasks WHERE id = ?")
    .bind(taskId)
    .first<{ name: string; last_known_state: string | null; last_execution_id: string | null; next_run: string | null }>())!;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
}

const DELIVERY: WorldSetup["delivery"] = {
  email: { kind: "condition_met", recipient: "one@example.test", payload: { task_name: "Launch" } },
  webhook: { id: "x", event_type: "task.condition_met", created_at: 1765700000, object: "event", api_version: "v1", data: {} },
};
const HOOK = { url: "https://hooks.example.test/in", secret: "whsec_synthetic", headers: {}, fingerprint: "fp-1" };

beforeAll(async () => {
  await applyD1Migrations(E.DB, E.TEST_MIGRATIONS);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  await E.DB.prepare("UPDATE runtime_flags SET enabled = 0 WHERE name = 'watches_paused'").run();
  await world().reset({ delivery: DELIVERY, webhook: HOOK });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("error policy (errors.py parity)", () => {
  it("classifies as Python does", () => {
    expect(classifyError(new Error("status_code: 402, credits are depleted"))).toBe("billing");
    expect(classifyError(new Error("429 Too Many Requests, quota"))).toBe("rate_limit");
    expect(classifyError(new Error("turn timed out after 600 s"))).toBe("timeout");
    expect(classifyError(new TypeError("fetch failed"))).toBe("network");
    expect(classifyError(new Error("D1_ERROR: no such table"))).toBe("system_error");
    expect(classifyError(new Error("turn failed: {}"))).toBe("agent_error");
    expect(classifyError(new Error("invalid input"))).toBe("user_error");
    expect(classifyError(new Error("something else"))).toBe("unknown");
  });

  it("retries and delays as Python does", () => {
    expect([0, 1, 2, 3].map((n) => retryDelayS("rate_limit", n))).toEqual([30, 120, 480, 1920]);
    expect([0, 1, 2].map((n) => retryDelayS("timeout", n))).toEqual([10, 30, 90]);
    expect(retryDelayS("unknown", 2)).toBe(2700);
    expect(shouldRetry("rate_limit", 4)).toBe(true);
    expect(shouldRetry("rate_limit", 5)).toBe(false);
    expect(shouldRetry("billing", 0)).toBe(false);
  });

  it("formats history times and known state as the backend does", () => {
    expect(pyIsoFromD1("2030-02-04T09:00:00.000000Z")).toBe("2030-02-04T09:00:00+00:00");
    expect(pyIsoFromD1("2030-02-04T09:00:00.123456Z")).toBe("2030-02-04T09:00:00.123456+00:00");
    expect(pyIsoformat("2030-02-06T09:00:00Z")).toBe("2030-02-06T09:00:00+00:00");
    expect(pyIsoformat("2030-02-06T14:30:00+05:30")).toBe("2030-02-06T14:30:00+05:30");
    expect(pyIsoformat("2030-02-06T09:00:00.5")).toBe("2030-02-06T09:00:00.500000+00:00");
    expect(pyIsoformat("2030-02-06")).toBe("2030-02-06T00:00:00+00:00");
    expect(pyIsoformat("2030-02-30T09:00:00Z")).toBeNull();
    expect(netloc("https://user@Example.test:443/a")).toBe("user@Example.test:443");
    expect(netloc("example.test/a")).toBe("example.test/a");
    expect(knownState('{"evidence":"Not yet."}')).toBe("Not yet.");
    expect(knownState('{"status":"x"}')).toBe('{"status":"x"}');
  });
});

describe("a run with a notification", () => {
  it("records the result as the backend does and delivers once", async () => {
    await using wf = await introspectWorkflow(E.DELIVER);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const { taskId, stub } = await start([final({ notification: "The widget shipped.", topic: "Widget launch" })]);
    await fireAt(stub, DUE);

    const [ex] = await executions(taskId);
    expect(ex.status).toBe("success");
    expect(ex.notification).toBe("The widget shipped.");
    expect(JSON.parse(ex.result)).toEqual({
      evidence: "Checked the maker's page.",
      notification: "The widget shipped.",
      confidence: 80,
      next_run: "2030-02-06T09:00:00+00:00",
      grounding_sources: [{ url: "https://example.test/news", title: "example.test" }],
      activity: [],
    });
    expect(JSON.parse(ex.grounding_sources!)).toEqual([{ url: "https://example.test/news", title: "example.test" }]);
    const t = await task(taskId);
    expect(t.name).toBe("Widget launch");
    expect(JSON.parse(t.last_known_state!)).toEqual({ evidence: "Checked the maker's page." });
    expect(t.last_execution_id).toBe(ex.id);
    expect(parseTime(t.next_run)).toBe(Date.parse("2030-02-06T09:00:00Z"));
    expect(await stub.current()).toBeUndefined();

    const instances = await wf.get();
    expect(instances).toHaveLength(1);
    await instances[0].waitForStatus("complete");
    const w = (await world().snapshot()) as unknown as State;
    expect(w.emailsSent).toBe(1);
    expect(w.hookRequests).toHaveLength(1);
  });

  it("An email error and webhook 500 still end in exactly one email and one delivered hook", async () => {
    await world().reset({ delivery: DELIVERY, webhook: HOOK, mailErrors: ["E_INTERNAL_SERVER_ERROR"], hookStatuses: [500] });
    await using wf = await introspectWorkflow(E.DELIVER);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const { taskId, stub } = await start([final({ notification: "The widget shipped." })]);
    await fireAt(stub, DUE);
    const [instance] = await wf.get();
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ email: "sent", webhook: "delivered", webhookAttempts: 2 });
    const w = (await world().snapshot()) as unknown as State;
    expect(w.emailsSent).toBe(1);
    expect(w.hookRequests).toHaveLength(2);
    expect((await executions(taskId))[0].status).toBe("success");
  });

  it("a turn cut off after delivery started is rerun without a second judgement or notify", async () => {
    await using wf = await introspectWorkflow(E.DELIVER);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const { taskId, stub } = await start([final({ notification: "The widget shipped." }), final({ notification: "A second answer." })]);
    await stub.setTurnFaults({ hangAfterDeliver: true });
    vi.setSystemTime(DUE);
    const firing = runDurableObjectAlarm(stub).catch(() => "aborted");
    await until(async () => (await wf.get()).length === 1);
    const [instance] = await wf.get();
    await instance.waitForStatus("complete");
    expect(((await world().snapshot()) as unknown as State).emailsSent).toBe(1);
    // Aborting resets FakeWorld too (its state is in memory): count afresh.
    await abortAllDurableObjects();
    await firing;
    await world().reset({ delivery: DELIVERY, webhook: HOOK });

    // The watchdog's alarm reruns the run; faults were in memory and are gone.
    const after = await getAgentByName(E.TURN, taskId);
    await fireAt(after, DUE + TURN_WATCHDOG_MS);
    expect(await wf.get()).toHaveLength(1);
    const w = (await world().snapshot()) as unknown as State;
    expect(w.mailRequests).toHaveLength(0);
    expect(w.hookRequests).toHaveLength(0);
    const rows = await executions(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0].notification).toBe("The widget shipped.");
    // No judgement since the abort (which cleared the judge's record of calls too).
    const seen = (await E.JUDGE.get(E.JUDGE.idFromName(taskId)).seenCalls()) as unknown as unknown[];
    expect(seen).toHaveLength(0);
    expect(parseTime((await task(taskId)).next_run)).toBe(Date.parse("2030-02-06T09:00:00Z"));
  });
});

describe("reruns after a cut-off", () => {
  it("cut off after the result is written: the rerun delivers it and does not judge again", async () => {
    await using wf = await introspectWorkflow(E.DELIVER);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const { taskId, stub } = await start([final({ notification: "The widget shipped." })]);
    await stub.setTurnFaults({ hangAfterRecord: true });
    vi.setSystemTime(DUE);
    const firing = runDurableObjectAlarm(stub).catch(() => "aborted");
    await until(async () => (await executions(taskId))[0]?.status === "success");
    await abortAllDurableObjects();
    await firing;
    await world().reset({ delivery: DELIVERY, webhook: HOOK });

    const after = await getAgentByName(E.TURN, taskId);
    await fireAt(after, DUE + TURN_WATCHDOG_MS);
    const rows = await executions(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "success", notification: "The widget shipped." });
    const seen = (await E.JUDGE.get(E.JUDGE.idFromName(taskId)).seenCalls()) as unknown as unknown[];
    expect(seen).toHaveLength(0);
    const instances = await wf.get();
    expect(instances).toHaveLength(1);
    await instances[0].waitForStatus("complete");
    expect(((await world().snapshot()) as unknown as State).emailsSent).toBe(1);
    expect(parseTime((await task(taskId)).next_run)).toBe(Date.parse("2030-02-06T09:00:00Z"));
  });
});

describe("what the judge is told", () => {
  it("the watch's agent_notes reach the judge's memory on its first run", async () => {
    const taskId = await addWatch();
    await E.DB.prepare("UPDATE tasks SET agent_notes = ? WHERE id = ?").bind("From mem0: the maker posts on Tuesdays.", taskId).run();
    await E.JUDGE.get(E.JUDGE.idFromName(taskId)).script([final()]);
    const stub = await getAgentByName(E.TURN, taskId);
    await stub.seed(taskId, d1Time(DUE));
    await fireAt(stub, DUE);
    const seen = (await E.JUDGE.get(E.JUDGE.idFromName(taskId)).seenCalls()) as unknown as { system: string }[];
    expect(seen[0].system).toContain("From mem0: the maker posts on Tuesdays.");
  });

  it("the last notification comes from its own run, even past the 5-run history", async () => {
    const { taskId, stub } = await start([final()]);
    const rows = [];
    for (let i = 0; i < 6; i++) {
      const at = d1Time(T0 - (6 - i) * HOUR_MS);
      rows.push(
        E.DB.prepare(
          "INSERT INTO task_executions (id, task_id, status, started_at, completed_at, result, notification, grounding_sources) VALUES (?, ?, 'success', ?, ?, ?, ?, '[]')",
        ).bind(uuid("ee"), taskId, at, at, JSON.stringify({ evidence: `run ${i}`, confidence: 50 }), i === 0 ? "Old news." : null),
      );
    }
    await E.DB.batch(rows);
    await fireAt(stub, DUE);
    const seen = (await E.JUDGE.get(E.JUDGE.idFromName(taskId)).seenCalls()) as unknown as { messages: unknown[] }[];
    const sent = JSON.stringify(seen[0].messages);
    expect(sent).toContain(`Last notification sent: ${pyIsoFromD1(d1Time(T0 - 6 * HOUR_MS))}: Old news.`);
    expect(sent).toContain("Evidence: run 5");
    expect(sent).not.toContain("Evidence: run 0");
  });
});

describe("a run without a notification", () => {
  it("starts no delivery, and a null next_run is kept in the audit trail and falls back to 24 h", async () => {
    await using wf = await introspectWorkflow(E.DELIVER);
    const { taskId, stub } = await start([final({ next_run: null })], { name: "Named already" });
    await fireAt(stub, DUE);
    const [ex] = await executions(taskId);
    expect(ex.status).toBe("success");
    expect(ex.notification).toBeNull();
    expect(JSON.parse(ex.result)).toMatchObject({ next_run: null, agent_requested_completion: true, completion_suppressed: true });
    expect(await wf.get()).toHaveLength(0);
    const t = await task(taskId);
    expect(t.name).toBe("Named already");
    expect(parseTime(t.next_run)).toBe(DUE + FALLBACK_MS);
  });
});

describe("failures", () => {
  it("a rate limit is recorded as retrying, and the retry reuses the execution row", async () => {
    const { taskId, stub } = await start([final({ next_run: "2030-02-06T09:00:00Z" })]);
    await stub.setTurnFaults({ judgeError: "429 Too Many Requests" });
    await fireAt(stub, DUE);
    let rows = await executions(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "retrying", error_category: "rate_limit", retry_count: 0 });
    expect(rows[0].error_message).toBe("Temporarily unable to process due to high demand. We'll retry automatically.");
    // 30 s by the policy, floored at the runtime's minimum retry.
    const retryAt = DUE + Math.max(30_000, MIN_RETRY_MS);
    expect(parseTime((await task(taskId)).next_run)).toBe(retryAt);

    await stub.setTurnFaults({});
    await fireAt(stub, retryAt);
    rows = await executions(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "success", error_category: null, error_message: null });
    expect(await stub.current()).toBeUndefined();
  });

  it("a turn past its deadline is a timeout, retried", async () => {
    const { taskId, stub } = await start([]);
    await stub.setTurnFaults({ judgeHang: true, budgetMs: 50, graceMs: 50 });
    await fireAt(stub, DUE);
    const [ex] = await executions(taskId);
    expect(ex).toMatchObject({ status: "retrying", error_category: "timeout" });
    expect(parseTime((await task(taskId)).next_run)).toBe(DUE + MIN_RETRY_MS);
  });

  it("the real judge stops itself at the deadline, so the retry is not refused as in progress", async () => {
    const { taskId, stub } = await start([{ hang: true }]);
    await stub.setTurnFaults({ budgetMs: 200 });
    await fireAt(stub, DUE);
    let [ex] = await executions(taskId);
    expect(ex).toMatchObject({ status: "retrying", error_category: "timeout" });

    await E.JUDGE.get(E.JUDGE.idFromName(taskId)).script([final()]);
    await fireAt(stub, parseTime((await task(taskId)).next_run)!);
    [ex] = await executions(taskId);
    expect(ex.status).toBe("success");
  });

  it("a reused row that was deleted is replaced by a new one", async () => {
    const { taskId, stub } = await start([final()]);
    await stub.setTurnFaults({ judgeError: "429 Too Many Requests" });
    await fireAt(stub, DUE);
    const [first] = await executions(taskId);
    await E.DB.prepare("DELETE FROM task_executions WHERE id = ?").bind(first.id).run();
    await stub.setTurnFaults({});
    await fireAt(stub, parseTime((await task(taskId)).next_run)!);
    const rows = await executions(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(first.id);
    expect(rows[0].status).toBe("success");
  });

  it("a turn that cannot record its failure ends the run: the next run starts a new row", async () => {
    const { taskId, stub } = await start([final()]);
    await stub.setTurnFaults({ judgeError: "429 Too Many Requests" });
    await fireAt(stub, DUE);
    await stub.setTurnFaults({ judgeError: "429 Too Many Requests", recordFailureDown: true });
    const retryAt = parseTime((await task(taskId)).next_run)!;
    await fireAt(stub, retryAt);
    expect(parseTime((await task(taskId)).next_run)).toBe(retryAt + FALLBACK_MS);
    expect(await stub.current()).toBeUndefined();
    await stub.setTurnFaults({});
    await fireAt(stub, retryAt + FALLBACK_MS);
    const rows = await executions(taskId);
    expect(rows.map((r) => r.status)).toEqual(["running", "success"]);
  });

  it("a failed merge does not fail a recorded run", async () => {
    const { taskId, stub } = await start([final({ next_run: null })]);
    await stub.setTurnFaults({ mergeDown: true });
    await fireAt(stub, DUE);
    const [ex] = await executions(taskId);
    expect(ex.status).toBe("success");
    expect(parseTime((await task(taskId)).next_run)).toBe(DUE + FALLBACK_MS);
  });

  it("a delivery that cannot start is flagged on the run, which stays a success", async () => {
    const { taskId, stub } = await start([final({ notification: "The widget shipped." })]);
    await stub.setTurnFaults({ deliverFails: true });
    await fireAt(stub, DUE);
    const [ex] = await executions(taskId);
    expect(ex.status).toBe("success");
    expect(JSON.parse(ex.result)).toMatchObject({ notification_failed: true });
    expect(await stub.current()).toBeUndefined();
  });

  it("billing is not retried: the run fails and the watch waits 24 h, with a new row next time", async () => {
    const { taskId, stub } = await start([final()]);
    await stub.setTurnFaults({ judgeError: "status_code: 402, credits are depleted" });
    await fireAt(stub, DUE);
    const [ex] = await executions(taskId);
    expect(ex).toMatchObject({ status: "failed", error_category: "billing", retry_count: 0 });
    expect(parseTime((await task(taskId)).next_run)).toBe(DUE + FALLBACK_MS);
    expect(await stub.current()).toBeUndefined();

    await stub.setTurnFaults({});
    await fireAt(stub, DUE + FALLBACK_MS);
    const rows = await executions(taskId);
    expect(rows.map((r) => r.status)).toEqual(["failed", "success"]);
  });

  it("a connector watch fails without a judgement until the MCP client exists", async () => {
    const { taskId, stub } = await start([final()], { connectors: ["notion"] });
    await fireAt(stub, DUE);
    const [ex] = await executions(taskId);
    expect(ex).toMatchObject({ status: "failed", error_category: "user_error" });
    const seen = (await E.JUDGE.get(E.JUDGE.idFromName(taskId)).seenCalls()) as unknown as unknown[];
    expect(seen).toHaveLength(0);
    expect(parseTime((await task(taskId)).next_run)).toBe(DUE + FALLBACK_MS);
  });

  it("retries stop at the category's limit", async () => {
    const { taskId, stub } = await start([]);
    await stub.setTurnFaults({ judgeError: "turn failed: model error" });
    let at = DUE;
    for (let i = 0; i < 3; i++) {
      await fireAt(stub, at);
      at = parseTime((await task(taskId)).next_run)!;
    }
    const rows = await executions(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", error_category: "agent_error", retry_count: 2 });
    expect(at).toBeGreaterThanOrEqual(DUE + FALLBACK_MS);
    expect(at - HOUR_MS).toBeGreaterThan(DUE);
  });
});

describe("run now (WatchAgent.runNow)", () => {
  const RUN_AT = T0 + 60_000;

  it("runs at once in place of the armed wake; the run's own next_run is armed after", async () => {
    const { taskId, stub } = await start([final({ notification: null })]);
    vi.setSystemTime(RUN_AT);
    const r = await stub.runNow(taskId, false);
    expect("executionId" in r).toBe(true);
    const id = (r as { executionId: string }).executionId;
    expect(await executions(taskId)).toMatchObject([{ id, status: "pending" }]);
    expect(await stub.pendingWakes()).toEqual([{ dueAtMs: RUN_AT, atMs: RUN_AT }]);
    await fireAt(stub, RUN_AT);
    expect(await executions(taskId)).toMatchObject([{ id, status: "success" }]);
    const next = Date.parse("2030-02-06T09:00:00Z");
    expect(await stub.pendingWakes()).toEqual([{ dueAtMs: next, atMs: next }]);
    expect(parseTime((await task(taskId)).next_run)).toBe(next);
  });

  it("a paused watch still runs, and nothing is armed after it, as Python's manual run", async () => {
    const { taskId, stub } = await start([final({ notification: null })]);
    await E.DB.prepare("UPDATE tasks SET state = 'paused' WHERE id = ?").bind(taskId).run();
    await stub.stop();
    const before = (await task(taskId)).next_run;
    vi.setSystemTime(RUN_AT);
    await stub.runNow(taskId, false);
    await fireAt(stub, RUN_AT);
    expect(await executions(taskId)).toMatchObject([{ status: "success" }]);
    expect(await stub.pendingWakes()).toEqual([]);
    expect((await task(taskId)).next_run).toBe(before);
  });

  it("an open row refuses it without force; force cancels that row and starts afresh at its retry count", async () => {
    const { taskId, stub } = await start([final({ notification: null })]);
    const stuck = uuid("ee");
    await E.DB.prepare("INSERT INTO task_executions (id, task_id, status, started_at, retry_count) VALUES (?, ?, 'running', ?, 2)")
      .bind(stuck, taskId, d1Time(T0 - 60_000))
      .run();
    expect(await stub.runNow(taskId, false)).toEqual({ busy: true });
    expect(await stub.pendingWakes()).toEqual([{ dueAtMs: DUE, atMs: DUE }]);
    vi.setSystemTime(RUN_AT);
    const r = (await stub.runNow(taskId, true)) as { executionId: string };
    const rows = await executions(taskId);
    expect(rows.find((x) => x.id === stuck)).toMatchObject({ status: "cancelled", error_message: "Execution cancelled by manual force run" });
    expect(rows.find((x) => x.id === r.executionId)).toMatchObject({ status: "pending" });
    expect(await stub.current()).toMatchObject({ executionId: r.executionId, retries: 2, manual: true });
  });

  it("two run-now calls at once open one run; the second is refused", async () => {
    const { taskId, stub } = await start([final({ notification: null })]);
    vi.setSystemTime(RUN_AT);
    const results = await Promise.all([stub.runNow(taskId, false), stub.runNow(taskId, false)]);
    expect(results.filter((r) => "busy" in r)).toHaveLength(1);
    expect(await executions(taskId)).toMatchObject([{ status: "pending" }]);
  });

  it("is refused while a turn runs, even with force, and opens no row", async () => {
    const { taskId, stub } = await start([final({ notification: null })]);
    await stub.setTurnFaults({ judgeHang: true, budgetMs: 300, graceMs: 50 });
    vi.setSystemTime(DUE);
    const firing = runDurableObjectAlarm(stub);
    await until(async () => (await executions(taskId))[0]?.status === "running");
    expect(await stub.runNow(taskId, true)).toEqual({ busy: true });
    await firing;
    expect((await executions(taskId)).map((r) => r.status)).toEqual(["retrying"]);
  });

  it("under the kill switch the deferred manual run is not drift", async () => {
    const { taskId, stub } = await start([final({ notification: null })]);
    await E.DB.prepare("UPDATE runtime_flags SET enabled = 1 WHERE name = 'watches_paused'").run();
    vi.setSystemTime(RUN_AT);
    await stub.runNow(taskId, false);
    expect(parseTime((await task(taskId)).next_run)).toBe(RUN_AT);
    await fireAt(stub, RUN_AT);
    expect(await stub.pendingWakes()).toEqual([{ dueAtMs: RUN_AT, atMs: RUN_AT + PAUSED_REARM_MS }]);
    const report = await checkHealth({ DB: E.DB, WATCH: E.TURN as never }, RUN_AT + 1000);
    expect(report.drift.filter((d) => d.taskId === taskId)).toEqual([]);
  });

  it("a finished run cut off before delivery is delivered before run now replaces it", async () => {
    await using wf = await introspectWorkflow(E.DELIVER);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const { taskId, stub } = await start([final({ notification: "The widget shipped." }), final({ notification: null })]);
    await stub.setTurnFaults({ hangAfterRecord: true });
    vi.setSystemTime(DUE);
    const firing = runDurableObjectAlarm(stub).catch(() => "aborted");
    await until(async () => (await executions(taskId))[0]?.status === "success");
    await abortAllDurableObjects();
    await firing;
    await world().reset({ delivery: DELIVERY, webhook: HOOK });

    const after = await getAgentByName(E.TURN, taskId);
    vi.setSystemTime(DUE + 60_000);
    expect("executionId" in (await after.runNow(taskId, false))).toBe(true);
    const instances = await wf.get();
    expect(instances).toHaveLength(1);
    await instances[0].waitForStatus("complete");
    expect(((await world().snapshot()) as unknown as State).emailsSent).toBe(1);
  });

  it("a manual run cut off on a paused watch is run again by its watchdog, then nothing is armed", async () => {
    const { taskId, stub } = await start([final({ notification: null })]);
    await E.DB.prepare("UPDATE tasks SET state = 'paused' WHERE id = ?").bind(taskId).run();
    await stub.stop();
    vi.setSystemTime(RUN_AT);
    await stub.runNow(taskId, false);
    await stub.setTurnFaults({ judgeHang: true, budgetMs: 600_000 });
    const firing = runDurableObjectAlarm(stub).catch(() => "aborted");
    await until(async () => (await executions(taskId))[0]?.status === "running");
    await abortAllDurableObjects();
    await firing;
    // The abort cleared the scripted judge too.
    await E.JUDGE.get(E.JUDGE.idFromName(taskId)).script([final({ notification: null })]);

    const after = await getAgentByName(E.TURN, taskId);
    await fireAt(after, RUN_AT + TURN_WATCHDOG_MS);
    expect((await executions(taskId)).map((r) => r.status)).toEqual(["success"]);
    expect(await after.pendingWakes()).toEqual([]);
  });

  it("a pause keeps a manual run still to come; a resume does not replace it", async () => {
    const { taskId, stub } = await start([final({ notification: null })]);
    vi.setSystemTime(RUN_AT);
    await stub.runNow(taskId, false);
    await E.DB.prepare("UPDATE tasks SET state = 'paused' WHERE id = ?").bind(taskId).run();
    await stub.stop(true);
    expect(await stub.pendingWakes()).toEqual([{ dueAtMs: RUN_AT, atMs: RUN_AT }]);
    await E.DB.prepare("UPDATE tasks SET state = 'active' WHERE id = ?").bind(taskId).run();
    expect(await stub.seed(taskId, d1Time(RUN_AT + 60_000))).toBe(RUN_AT);
    await fireAt(stub, RUN_AT);
    expect(await executions(taskId)).toMatchObject([{ status: "success" }]);
    const next = Date.parse("2030-02-06T09:00:00Z");
    expect(await stub.pendingWakes()).toEqual([{ dueAtMs: next, atMs: next }]);
  });
});

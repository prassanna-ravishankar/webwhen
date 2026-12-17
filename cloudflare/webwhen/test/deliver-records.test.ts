// The Deliver Workflow's D1 record store, against the Python code it replaces.
// Reference values were computed with the backend's own code. Synthetic data only.
import { applyD1Migrations, introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { D1DeliveryRecords, formatNextRun, mdToHtml, pyJson } from "../src/deliver/records";
import { startDelivery, type DeliverOutcome } from "../src/deliver/workflow";
import { d1Time } from "../src/watch/time";
import type { Env, State } from "./entry";

const E = env as unknown as Env;
const T = Date.parse("2030-03-04T09:00:00.123Z");
const world = () => E.WORLD.get(E.WORLD.idFromName("world"));

let n = 0;
const id = (p: string) => `${p}000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

interface Opts {
  channels?: string[];
  notificationEmail?: string | null;
  verified?: string[];
  firstRun?: boolean;
  context?: Record<string, unknown> | null;
  taskHook?: { url?: string; secret?: string };
  userHook?: { url?: string; secret?: string; enabled?: boolean };
  headers?: Record<string, string>;
}

async function fixture(o: Opts = {}) {
  const userId = id("a1");
  const taskId = id("b1");
  const executionId = id("c1");
  const account = `${userId}@example.test`;
  const stmts = [
    E.DB.prepare("INSERT INTO users (id, clerk_user_id, email, verified_notification_emails, webhook_url, webhook_secret, webhook_enabled) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
      userId,
      `clerk_${userId}`,
      account,
      JSON.stringify(o.verified ?? []),
      o.userHook?.url ?? null,
      o.userHook?.secret ?? null,
      o.userHook?.enabled ? 1 : 0,
    ),
    E.DB.prepare(
      `INSERT INTO tasks (id, user_id, name, search_query, condition_description, notification_channels, notification_email, context, webhook_url, webhook_secret, notifications)
       VALUES (?, ?, 'Widget launch', 'Has the synthetic widget shipped?', 'General availability', ?, ?, ?, ?, ?, ?)`,
    ).bind(
      taskId,
      userId,
      JSON.stringify(o.channels ?? ["email", "webhook"]),
      o.notificationEmail ?? null,
      o.context === undefined ? null : JSON.stringify(o.context),
      o.taskHook?.url ?? null,
      o.taskHook?.secret ?? null,
      JSON.stringify(o.headers ? [{ type: "webhook", headers: o.headers }] : []),
    ),
  ];
  if (!o.firstRun) {
    stmts.push(
      E.DB.prepare("INSERT INTO task_executions (id, task_id, status, completed_at, result, notification) VALUES (?, ?, 'success', ?, '{}', NULL)").bind(
        id("c0"),
        taskId,
        d1Time(T - 86_400_000),
      ),
    );
  }
  const sources = Array.from({ length: 6 }, (_, i) => ({ url: `https://example.test/s${i}`, title: "example.test" }));
  stmts.push(
    E.DB.prepare("INSERT INTO task_executions (id, task_id, status, completed_at, result, notification, grounding_sources) VALUES (?, ?, 'success', ?, ?, ?, ?)").bind(
      executionId,
      taskId,
      d1Time(T),
      JSON.stringify({ evidence: "Checked.", notification: "The widget **shipped**.\nLine two", confidence: 80, next_run: "2030-03-05T14:30:00+05:30" }),
      "The widget **shipped**.\nLine two",
      JSON.stringify(sources),
    ),
  );
  await E.DB.batch(stmts);
  return { userId, taskId, executionId, account, sources };
}

const records = () => new D1DeliveryRecords(E.DB, undefined, () => T + 60_000);

beforeAll(async () => {
  await applyD1Migrations(E.DB, E.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await world().reset({ delivery: { email: null, webhook: null } });
});

describe("formats (Python parity)", () => {
  it("renders markdown as Python-Markdown with nl2br does", () => {
    expect(mdToHtml("The widget **shipped**.\nLine two")).toBe("<p>The widget <strong>shipped</strong>.<br />\nLine two</p>");
    expect(mdToHtml("- one\n- two\n\nSee [the page](https://example.test/a).")).toBe(
      '<ul>\n<li>one</li>\n<li>two</li>\n</ul>\n<p>See <a href="https://example.test/a">the page</a>.</p>',
    );
  });

  it("formats next_run as _format_next_run does, in the value's own offset", () => {
    expect(formatNextRun("2030-03-05T14:30:00+05:30")).toBe("March 05, 2030 at 02:30 PM");
    expect(formatNextRun("2030-03-05T00:05:00+00:00")).toBe("March 05, 2030 at 12:05 AM");
    expect(formatNextRun(null)).toBeNull();
  });

  it("dumps JSON as json.dumps(sort_keys=True, separators) does", () => {
    expect(pyJson(["u", { "X-B": "2", "X-A": "naïve ✓" }])).toBe('["u",{"X-A":"na\\u00efve \\u2713","X-B":"2"}]');
  });
});

describe("loadDelivery", () => {
  it("builds the condition-met email and the webhook event as the backend does", async () => {
    const f = await fixture({ notificationEmail: "other@example.test", verified: ["other@example.test"], context: { source: "synthetic" } });
    const d = await records().loadDelivery(f.executionId);
    expect(d.email).toEqual({
      kind: "condition_met",
      workflowId: "torale-condition-met",
      recipient: "other@example.test",
      payload: {
        task_name: "Widget launch",
        search_query: "Has the synthetic widget shipped?",
        answer: "<p>The widget <strong>shipped</strong>.<br />\nLine two</p>",
        grounding_sources: f.sources.slice(0, 5).map((s) => ({ uri: s.url, title: s.title })),
        task_id: f.taskId,
        task_url: `https://webwhen.ai/dashboard/tasks/${f.taskId}`,
        execution_id: f.executionId,
        next_run: "March 05, 2030 at 02:30 PM",
        confidence: "80%",
      },
    });
    expect(d.webhook).toEqual({
      id: f.executionId,
      event_type: "task.condition_met",
      created_at: Math.floor(T / 1000),
      object: "event",
      api_version: "v1",
      data: {
        task: { id: f.taskId, name: "Widget launch", search_query: "Has the synthetic widget shipped?", condition_description: "General availability" },
        execution: { id: f.executionId, notification: "The widget **shipped**.\nLine two", completed_at: "2030-03-04 09:00:00.123000+00:00" },
        result: { answer: "The widget **shipped**.\nLine two", grounding_sources: f.sources },
        context: { source: "synthetic" },
      },
    });
  });

  it("an unverified custom address falls back to the account email", async () => {
    const f = await fixture({ notificationEmail: "other@example.test" });
    expect((await records().loadDelivery(f.executionId)).email?.recipient).toBe(f.account);
  });

  it("the first successful run sends the welcome email to the account address", async () => {
    const f = await fixture({ firstRun: true, notificationEmail: "other@example.test", verified: ["other@example.test"] });
    const d = await records().loadDelivery(f.executionId);
    expect(d.email).toMatchObject({ kind: "welcome", workflowId: "torale-task-welcome", recipient: f.account });
    expect(d.email?.payload).toMatchObject({ condition_met: true, next_run: "March 05, 2030 at 02:30 PM" });
    expect(d.email?.payload).not.toHaveProperty("confidence");
  });

  it("is still the condition-met email when a later run has succeeded since", async () => {
    const f = await fixture({ firstRun: true });
    await E.DB.prepare("INSERT INTO task_executions (id, task_id, status, completed_at, result) VALUES (?, ?, 'success', ?, '{}')")
      .bind(id("c9"), f.taskId, d1Time(T + 3_600_000))
      .run();
    expect((await records().loadDelivery(f.executionId)).email?.kind).toBe("welcome");
  });

  it("channels off are null; the stored event wins once the delivery is opened", async () => {
    const off = await fixture({ channels: ["email"] });
    expect((await records().loadDelivery(off.executionId)).webhook).toBeNull();

    const f = await fixture({});
    const r = records();
    const first = (await r.loadDelivery(f.executionId)).webhook!;
    await r.openWebhook({ executionId: f.executionId, taskId: f.taskId, url: "https://hooks.example.test/in", payload: JSON.stringify(first), fingerprint: "fp" });
    await E.DB.prepare("UPDATE tasks SET name = 'Renamed' WHERE id = ?").bind(f.taskId).run();
    expect((await r.loadDelivery(f.executionId)).webhook).toEqual(first);
  });
});

describe("email records and limits", () => {
  it("counts as check_spam_limits does, and records one row per execution", async () => {
    const f = await fixture();
    const r = records();
    const rows = [
      [d1Time(T - 2 * 86_400_000), "email"], // outside the day
      [d1Time(T - 7_200_000), "email"], // in the day, outside the hour
      [d1Time(T - 60_000), "email"],
      [d1Time(T - 60_000), "email_verification"], // never counted
    ];
    await E.DB.batch(
      rows.map(([at, type]) =>
        E.DB.prepare("INSERT INTO notification_sends (user_id, recipient_email, notification_type, created_at) VALUES (?, ?, ?, ?)").bind(f.userId, f.account, type, at),
      ),
    );
    expect(await r.emailCounts(f.userId, f.account, T)).toEqual({ userDay: 2, recipientHour: 1 });
    const rec = { executionId: f.executionId, userId: f.userId, taskId: f.taskId, recipient: f.account, status: "success" as const, error: null };
    await r.recordEmail(rec);
    await r.recordEmail({ ...rec, status: "failed", error: "repeat" });
    const sent = await E.DB.prepare("SELECT status, error_message FROM notification_sends WHERE execution_id = ?").bind(f.executionId).all();
    expect(sent.results).toEqual([{ status: "success", error_message: null }]);
  });
});

describe("webhook settings and rows", () => {
  it("resolves task over user, as resolve_config does, with the Python fingerprint", async () => {
    const f = await fixture({ taskHook: { url: "https://hooks.example.test/in", secret: "" }, userHook: { secret: "whsec_synthetic" }, headers: { "X-B": "2", "X-A": "naïve ✓" } });
    // json.dumps([url, secret, headers, "task:user"], sort_keys=True, separators=(",", ":")), sha256: computed in Python.
    expect(await records().webhookConfig(f.taskId)).toEqual({
      url: "https://hooks.example.test/in",
      secret: "whsec_synthetic",
      headers: { "X-B": "2", "X-A": "naïve ✓" },
      fingerprint: "f27fa12f148a758d274fc33b1bd797f13e9c8603f812b702761be6488e0b5d3a",
    });
  });

  it("a user-level hook needs webhooks enabled, and the channel must be on", async () => {
    const r = records();
    const disabled = await fixture({ userHook: { url: "https://hooks.example.test/u", secret: "s", enabled: false } });
    expect(await r.webhookConfig(disabled.taskId)).toBeNull();
    const enabled = await fixture({ userHook: { url: "https://hooks.example.test/u", secret: "s", enabled: true } });
    expect((await r.webhookConfig(enabled.taskId))?.url).toBe("https://hooks.example.test/u");
    const off = await fixture({ channels: ["email"], taskHook: { url: "https://hooks.example.test/t", secret: "s" } });
    expect(await r.webhookConfig(off.taskId)).toBeNull();
  });

  it("keeps one row per execution; attempts never go backwards; closed rows stay closed", async () => {
    const f = await fixture();
    const r = records();
    const open = { executionId: f.executionId, taskId: f.taskId, url: "https://hooks.example.test/in", payload: '{"id":"x"}', fingerprint: "fp" };
    await r.openWebhook(open);
    await r.openWebhook({ ...open, payload: '{"id":"y"}' });
    const row = () =>
      E.DB.prepare("SELECT payload, attempt_number, http_status, error_message, delivered_at, failed_at, next_retry_at FROM webhook_deliveries WHERE execution_id = ?")
        .bind(f.executionId)
        .all();
    expect((await row()).results).toHaveLength(1);
    expect((await row()).results[0]).toMatchObject({ payload: '{"id":"x"}', attempt_number: 0 });

    const attempt = { executionId: f.executionId, ok: false, httpStatus: 500, error: "HTTP 500", signature: "sig" };
    await r.recordWebhookAttempt({ ...attempt, attempt: 2, nextRetryAtMs: T + 900_000 });
    await r.recordWebhookAttempt({ ...attempt, attempt: 1, error: "older", nextRetryAtMs: T + 300_000 });
    expect((await row()).results[0]).toMatchObject({ attempt_number: 2, error_message: "HTTP 500", next_retry_at: d1Time(T + 900_000), failed_at: null });

    await r.recordWebhookAttempt({ ...attempt, attempt: 3, ok: true, httpStatus: 200, error: null, nextRetryAtMs: null });
    const done = (await row()).results[0] as Record<string, unknown>;
    expect(done).toMatchObject({ attempt_number: 3, http_status: 200, error_message: null, next_retry_at: null, failed_at: null });
    expect(done.delivered_at).not.toBeNull();
    await r.closeWebhook(f.executionId, "gave up");
    expect((await row()).results[0]).toMatchObject({ failed_at: null, error_message: null });
  });

  it("a final failure closes the row", async () => {
    const f = await fixture();
    const r = records();
    await r.openWebhook({ executionId: f.executionId, taskId: f.taskId, url: "https://hooks.example.test/in", payload: "{}", fingerprint: "fp" });
    await r.recordWebhookAttempt({ executionId: f.executionId, attempt: 4, ok: false, httpStatus: 500, error: "HTTP 500", signature: "s", nextRetryAtMs: null });
    const row = await E.DB.prepare("SELECT failed_at, next_retry_at FROM webhook_deliveries WHERE execution_id = ?").bind(f.executionId).first<Record<string, unknown>>();
    expect(row?.failed_at).not.toBeNull();
    expect(row?.next_retry_at).toBeNull();
  });
});

describe("the Workflow on D1 records", () => {
  it("delivers email and webhook once and records both", async () => {
    const f = await fixture({ taskHook: { url: "https://hooks.example.test/in", secret: "whsec_synthetic" }, notificationEmail: "other@example.test", verified: ["other@example.test"] });
    await world().reset({ delivery: { email: null, webhook: null }, novuStatuses: [500], hookStatuses: [500] });
    await using instance = await introspectWorkflowInstance(E.DELIVER_D1, f.executionId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const p = { executionId: f.executionId, taskId: f.taskId, userId: f.userId };
    await startDelivery(E.DELIVER_D1, p);
    await startDelivery(E.DELIVER_D1, p);
    await instance.waitForStatus("complete");
    expect((await instance.getOutput()) as DeliverOutcome).toEqual({ email: "sent", webhook: "delivered", webhookAttempts: 2 });

    const w = (await world().snapshot()) as unknown as State;
    expect(w.emailsSent).toBe(1);
    expect((w.novuRequests.at(-1)?.body as { to: { subscriberId: string } }).to.subscriberId).toBe("other@example.test");
    const stored = await E.DB.prepare("SELECT payload, attempt_number, delivered_at FROM webhook_deliveries WHERE execution_id = ?")
      .bind(f.executionId)
      .first<{ payload: string; attempt_number: number; delivered_at: string | null }>();
    expect(w.hookRequests.map((h) => h.body)).toEqual([stored!.payload, stored!.payload]);
    expect(stored).toMatchObject({ attempt_number: 2 });
    expect(stored!.delivered_at).not.toBeNull();
    const sends = await E.DB.prepare("SELECT recipient_email, status FROM notification_sends WHERE execution_id = ?").bind(f.executionId).all();
    expect(sends.results).toEqual([{ recipient_email: "other@example.test", status: "success" }]);
  });
});

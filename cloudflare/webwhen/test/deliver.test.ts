import { env } from "cloudflare:workers";
import { introspectWorkflowInstance } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { triggerNovu, RetryableNovuError } from "../src/deliver/novu";
import type { EmailIntent, Ports, WebhookConfig } from "../src/deliver/ports";
import { sign } from "../src/deliver/signature";
import { postWebhook, type WebhookEvent, webhookBody } from "../src/deliver/webhook";
import { type DeliverOutcome, type DeliverParams, startDelivery, WEBHOOK_RETRY_DELAYS_S } from "../src/deliver/workflow";
import type { Env, State, WorldSetup } from "./entry";

const E = env as unknown as Env;
const world = () => E.WORLD.get(E.WORLD.idFromName("world"));

const HOOK: WebhookConfig = {
  url: "https://hooks.example.test/in",
  secret: "whsec_synthetic",
  headers: { "X-Custom": "yes", "X-Webwhen-Signature": "spoofed" },
  fingerprint: "fp-1",
};

let counter = 0;
type Channels = { email?: EmailIntent | null; webhook?: WebhookEvent | null };

function run(over: Channels = {}) {
  counter++;
  const executionId = `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
  const p: DeliverParams = {
    executionId,
    taskId: "00000000-0000-4000-8000-0000000000aa",
    userId: "00000000-0000-4000-8000-0000000000bb",
  };
  const delivery = {
    email: { kind: "condition_met", workflowId: "condition-met", recipient: "one@example.test", payload: { task_name: "Launch" } } as EmailIntent | null,
    webhook: {
      id: executionId,
      event_type: "task.condition_met",
      created_at: 1765700000,
      object: "event",
      api_version: "v1",
      data: { task: { name: "Zoë" } },
    } as WebhookEvent | null,
    ...over,
  };
  return { p, delivery };
}

async function deliver(setup: Omit<WorldSetup, "delivery">, r: ReturnType<typeof run>, starts = 1) {
  await world().reset({ webhook: HOOK, ...setup, delivery: r.delivery });
  await using instance = await introspectWorkflowInstance(E.DELIVER, r.p.executionId);
  await instance.modify(async (m) => {
    await m.disableSleeps();
    await m.disableRetryDelays();
  });
  // Sequential: a later start for the same execution meets an existing instance.
  const started = [];
  for (let i = 0; i < starts; i++) started.push(await startDelivery(E.DELIVER, r.p));
  await instance.waitForStatus("complete");
  const outcome = (await instance.getOutput()) as DeliverOutcome;
  // RPC typing loses this nested type; it is the State that snapshot() returns.
  return { outcome, world: (await world().snapshot()) as unknown as State, started };
}

describe("signature", () => {
  it("matches the Python signer byte for byte", async () => {
    // From backend notifications/webhook.py, WebhookPayload.model_dump_json() and
    // WebhookSignature.sign(body, "whsec_synthetic", 1765700001).
    const event: WebhookEvent = {
      id: "00000000-0000-4000-8000-000000000021",
      event_type: "task.condition_met",
      created_at: 1765700000,
      object: "event",
      api_version: "v1",
      data: { task: { id: "t", name: 'Zoë "launch"' }, result: { answer: "naïve ✓", n: 2.5 } },
    };
    const body = webhookBody(event);
    expect(body).toBe(
      '{"id":"00000000-0000-4000-8000-000000000021","event_type":"task.condition_met","created_at":1765700000,' +
        '"object":"event","api_version":"v1","data":{"task":{"id":"t","name":"Zoë \\"launch\\""},' +
        '"result":{"answer":"naïve ✓","n":2.5}}}',
    );
    expect(await sign(body, "whsec_synthetic", 1765700001)).toBe(
      "t=1765700001,v1=4d50be03775fb2355ec17a7e9c4d159a58f5a392764c286ee3a24a4d78ae06f7",
    );
  });
});

function stubPorts(fetch: Ports["fetch"], secretKey: string | null = "k"): Ports {
  return { records: {} as Ports["records"], fetch, novu: { apiUrl: "https://novu.fake", secretKey }, now: () => 1765700001000 };
}

describe("novu client", () => {
  it("skips without a key and sends nothing", async () => {
    let calls = 0;
    const r = await triggerNovu(stubPorts(async () => (calls++, new Response()), null), "k1", "wf", "a@example.test", {});
    expect(r).toEqual({ status: "skipped" });
    expect(calls).toBe(0);
  });

  it("sends the idempotency key and transaction id, and classifies failures", async () => {
    let seen: Request | undefined;
    const ok = await triggerNovu(
      stubPorts(async (i, init) => ((seen = new Request(i, init)), Response.json({ data: { transactionId: "tx" } }, { status: 201 }))),
      "deliver-condition_met-e1", "wf", "a@example.test", { x: 1 },
    );
    expect(ok).toEqual({ status: "sent", transactionId: "tx" });
    expect(seen!.headers.get("Idempotency-Key")).toBe("deliver-condition_met-e1");
    expect(await seen!.json()).toEqual({
      name: "wf", to: { subscriberId: "a@example.test", email: "a@example.test" }, payload: { x: 1 }, transactionId: "deliver-condition_met-e1",
    });
    for (const status of [500, 503, 429, 409]) {
      await expect(triggerNovu(stubPorts(async () => new Response("", { status })), "k", "wf", "a", {})).rejects.toBeInstanceOf(RetryableNovuError);
    }
    const bad = await triggerNovu(stubPorts(async () => new Response("bad subscriber", { status: 400 })), "k", "wf", "a", {});
    expect(bad).toEqual({ status: "failed", error: "Novu HTTP 400: bad subscriber" });
  });
});

describe("webhook client", () => {
  it("signs, keeps reserved headers and reports failures without throwing", async () => {
    let seen: Request | undefined;
    const body = '{"id":"e1"}';
    const r = await postWebhook(stubPorts(async (i, init) => ((seen = new Request(i, init)), new Response("", { status: 202 }))), HOOK, body, {
      id: "e1",
      event_type: "task.condition_met",
    });
    expect(r.ok).toBe(true);
    expect(seen!.headers.get("X-Webwhen-Signature")).toBe(await sign(body, HOOK.secret, 1765700001));
    expect(seen!.headers.get("X-Custom")).toBe("yes");
    expect(seen!.headers.get("X-Webwhen-Delivery")).toBe("e1");
    let redirectMode: string | undefined;
    const moved = await postWebhook(
      stubPorts(async (_i, init) => ((redirectMode = init?.redirect), new Response("", { status: 302, headers: { Location: "https://elsewhere.example.test" } }))),
      HOOK, body, { id: "e1", event_type: "task.condition_met" },
    );
    expect(redirectMode).toBe("manual");
    expect(moved).toMatchObject({ ok: false, httpStatus: 302 });
    const huge = await postWebhook(stubPorts(async () => new Response("x".repeat(5_000_000), { status: 500 })), HOOK, body, {
      id: "e1",
      event_type: "task.condition_met",
    });
    expect(huge.error).toBe(`HTTP 500: ${"x".repeat(200)}`);
    const down = await postWebhook(stubPorts(async () => { throw new Error("refused"); }), HOOK, body, { id: "e1", event_type: "task.condition_met" });
    expect(down).toMatchObject({ ok: false, httpStatus: null, error: "Request error: refused" });
  });
});

describe("deliver workflow", () => {
  it("sends the email and the webhook once each, and records both", async () => {
    const r = run();
    const { outcome, world: w } = await deliver({}, r);
    expect(outcome).toEqual({ email: "sent", webhook: "delivered", webhookAttempts: 1 });
    expect(w.emailsSent).toBe(1);
    expect(w.emailRows[r.p.executionId]).toMatchObject({ status: "success", error: null, recipient: "one@example.test" });
    expect(w.hookRequests).toHaveLength(1);
    const [req] = w.hookRequests;
    expect(req.body).toBe(webhookBody(r.delivery.webhook!));
    const ts = Number(req.headers["x-webwhen-timestamp"]);
    expect(req.headers["x-webwhen-signature"]).toBe(await sign(req.body, HOOK.secret, ts));
    expect(w.deliveries[r.p.executionId].attempts).toMatchObject([{ attempt: 1, ok: true, nextRetryAtMs: null }]);
  });

  it("keeps recipient, payload and hook URL out of params and step outputs", async () => {
    const r = run();
    await world().reset({ webhook: HOOK, delivery: r.delivery });
    await using instance = await introspectWorkflowInstance(E.DELIVER, r.p.executionId);
    await instance.modify(async (m) => await m.disableSleeps());
    await startDelivery(E.DELIVER, r.p);
    await instance.waitForStatus("complete");
    const stored = JSON.stringify({
      params: r.p,
      steps: await Promise.all(
        ["load", "email:send", "email:record", "webhook:open", "webhook:attempt-1", "webhook:record-1"].map((name) =>
          instance.waitForStepResult({ name }),
        ),
      ),
      output: await instance.getOutput(),
    });
    expect(stored).toContain(r.p.executionId);
    for (const secret of ["one@example.test", HOOK.url, HOOK.secret, "Zoë", "Launch"]) expect(stored).not.toContain(secret);
  });

  it("5xx then success: retries the webhook after 60 s and does not resend the email", async () => {
    const r = run();
    const { outcome, world: w } = await deliver({ hookStatuses: [503] }, r);
    expect(outcome).toEqual({ email: "sent", webhook: "delivered", webhookAttempts: 2 });
    expect(w.novuRequests).toHaveLength(1);
    expect(w.hookRequests).toHaveLength(2);
    expect(new Set(w.hookRequests.map((h) => h.body)).size).toBe(1);
    expect(new Set(w.hookRequests.map((h) => h.headers["x-webwhen-delivery"]))).toEqual(new Set([r.p.executionId]));
    const [first, second] = w.deliveries[r.p.executionId].attempts;
    expect(first).toMatchObject({ attempt: 1, ok: false, httpStatus: 503 });
    expect(Math.round((first.nextRetryAtMs! - first.recordedAtMs) / 1000)).toBe(60);
    expect(second).toMatchObject({ attempt: 2, ok: true, nextRetryAtMs: null });
  });

  it("gives up after four attempts, spaced 60, 300 and 900 s", async () => {
    const r = run({ email: null });
    const { outcome, world: w } = await deliver({ hookStatuses: [500, 500, 500, 500] }, r);
    expect(outcome).toEqual({ email: "none", webhook: "failed", webhookAttempts: 4 });
    const attempts = w.deliveries[r.p.executionId].attempts;
    expect(attempts.map((a) => a.attempt)).toEqual([1, 2, 3, 4]);
    const spacing = attempts.slice(0, 3).map((a) => Math.round((a.nextRetryAtMs! - a.recordedAtMs) / 1000));
    expect(spacing).toEqual([...WEBHOOK_RETRY_DELAYS_S]);
    expect(attempts[3]).toMatchObject({ ok: false, httpStatus: 500, nextRetryAtMs: null });
  });

  it("killed after Novu accepted: the retried step sends no second email", async () => {
    const r = run({ webhook: null });
    const { outcome, world: w } = await deliver({ faults: { "novu:accept-then-drop": 1 } }, r);
    expect(outcome.email).toBe("sent");
    const key = `deliver-condition_met-${r.p.executionId}`;
    expect(w.novuRequests.map((n) => n.key)).toEqual([key, key]);
    expect(w.emailsSent).toBe(1);
    expect(Object.keys(w.emailRows)).toEqual([r.p.executionId]);
  });

  it("connection lost after the receiver got the webhook: a failed attempt, retried with the same delivery id and body", async () => {
    // As in the Python service, a network error is a failed attempt, not a step
    // crash; the receiver dedupes the repeat on X-Webwhen-Delivery.
    const r = run({ email: null });
    const { outcome, world: w } = await deliver({ faults: { "hook:accept-then-drop": 1 } }, r);
    expect(outcome).toMatchObject({ webhook: "delivered", webhookAttempts: 2 });
    expect(w.hookRequests).toHaveLength(2);
    expect(w.hookRequests[0].body).toBe(w.hookRequests[1].body);
    expect(w.hookRequests[0].headers["x-webwhen-delivery"]).toBe(w.hookRequests[1].headers["x-webwhen-delivery"]);
    expect(w.deliveries[r.p.executionId].attempts).toMatchObject([
      { attempt: 1, ok: false, httpStatus: null, error: expect.stringContaining("Request error") },
      { attempt: 2, ok: true },
    ]);
  });

  it("killed after a record write: the retried record step leaves one row", async () => {
    const r = run();
    const { outcome, world: w } = await deliver(
      { hookStatuses: [502], faults: { "records:recordEmail-after-write": 1, "records:recordWebhookAttempt-after-write": 2 } },
      r,
    );
    expect(outcome).toEqual({ email: "sent", webhook: "delivered", webhookAttempts: 2 });
    expect(w.emailsSent).toBe(1);
    expect(w.novuRequests).toHaveLength(1);
    expect(Object.keys(w.emailRows)).toHaveLength(1);
    expect(w.deliveries[r.p.executionId].attempts.map((a) => a.attempt)).toEqual([1, 2]);
    expect(w.hookRequests).toHaveLength(2);
  });

  it("a record store that stays down for the email does not stop the webhook", async () => {
    const r = run();
    const { outcome, world: w } = await deliver({ faults: { "records:recordEmail-down": 99 } }, r);
    expect(outcome).toEqual({ email: "sent", webhook: "delivered", webhookAttempts: 1 });
    expect(w.emailsSent).toBe(1);
    expect(w.emailRows).toEqual({});
    expect(w.hookRequests).toHaveLength(1);
  });

  it("an email that keeps failing does not delay or stop the webhook", async () => {
    const r = run();
    const { outcome, world: w } = await deliver({ novuStatuses: [503, 503, 503, 503, 503] }, r);
    expect(outcome).toEqual({ email: "failed", webhook: "delivered", webhookAttempts: 1 });
    expect(w.emailRows[r.p.executionId]).toMatchObject({ status: "failed", error: "Novu HTTP 503" });
    expect(w.hookRequests).toHaveLength(1);
  });

  it("the webhook goes out while the email is still waiting to retry", async () => {
    // email:send keeps its real 30 s retry delay; nothing else waits. If the
    // branches ran in sequence, webhook:record-1 would come after that delay
    // and this test would time out.
    const r = run();
    await world().reset({ webhook: HOOK, delivery: r.delivery, novuStatuses: [503] });
    await using instance = await introspectWorkflowInstance(E.DELIVER, r.p.executionId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays([{ name: "webhook:attempt-1" }, { name: "webhook:record-1" }]);
    });
    await startDelivery(E.DELIVER, r.p);
    await instance.waitForStepResult({ name: "webhook:record-1" });
    const w = (await world().snapshot()) as unknown as State;
    expect(w.hookRequests).toHaveLength(1);
    expect(w.novuRequests).toHaveLength(1); // the email's second try has not happened yet
    expect(w.emailsSent).toBe(0);
  }, 10_000);

  it("a webhook step that runs out of retries closes the delivery instead of leaving it pending", async () => {
    const r = run({ email: null });
    const { outcome, world: w } = await deliver({ hookStatuses: [500], faults: { "records:webhookConfig-down": 99 } }, r);
    // webhook:open itself cannot read the settings, so nothing was opened.
    expect(outcome).toEqual({ email: "none", webhook: "abandoned", webhookAttempts: 0 });
    const r2 = run({ email: null });
    await world().reset({ webhook: HOOK, delivery: r2.delivery, hookStatuses: [500] });
    await using instance = await introspectWorkflowInstance(E.DELIVER, r2.p.executionId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      await m.mockStepError({ name: "webhook:attempt-2" }, new Error("injected: step keeps dying"));
    });
    await startDelivery(E.DELIVER, r2.p);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ email: "none", webhook: "abandoned", webhookAttempts: 2 });
    const w2 = (await world().snapshot()) as unknown as State;
    expect(w2.deliveries[r2.p.executionId].closed).toBe("Delivery attempt failed; outcome unknown");
    expect(w2.deliveries[r2.p.executionId].attempts).toMatchObject([{ attempt: 1, ok: false, httpStatus: 500 }]);
  });

  it("a duplicate start for the same execution joins the first instance", async () => {
    const r = run();
    const { outcome, world: w, started } = await deliver({}, r, 2);
    expect(started.map((i) => i.id)).toEqual([r.p.executionId, r.p.executionId]);
    expect(outcome).toEqual({ email: "sent", webhook: "delivered", webhookAttempts: 1 });
    expect(w.novuRequests).toHaveLength(1);
    expect(w.hookRequests).toHaveLength(1);
  });

  it("stops when the webhook settings change between attempts", async () => {
    const r = run({ email: null });
    const { outcome, world: w } = await deliver({ hookStatuses: [500], rotateSecretAfterHookPosts: 1 }, r);
    expect(outcome).toEqual({ email: "none", webhook: "config_changed", webhookAttempts: 1 });
    expect(w.hookRequests).toHaveLength(1);
    expect(w.deliveries[r.p.executionId].attempts[1]).toMatchObject({
      attempt: 2, ok: false, error: "Webhook configuration changed or removed", nextRetryAtMs: null,
    });
  });

  it.each([
    [{ userDay: 100, recipientHour: 0 }],
    [{ userDay: 0, recipientHour: 10 }],
  ])("over a spam limit %o: no send and no record, as today", async (emailCounts) => {
    const r = run({ webhook: null });
    const { outcome, world: w } = await deliver({ emailCounts }, r);
    expect(outcome.email).toBe("limited");
    expect(w.novuRequests).toHaveLength(0);
    expect(w.emailRows).toEqual({});
  });

  it("a welcome email skips the limits and is not recorded, as today", async () => {
    const r = run({
      webhook: null,
      email: { kind: "welcome", workflowId: "welcome", recipient: "one@example.test", payload: {} },
    });
    const { outcome, world: w } = await deliver({ emailCounts: { userDay: 100, recipientHour: 10 } }, r);
    expect(outcome.email).toBe("sent");
    expect(w.novuRequests.map((n) => n.key)).toEqual([`deliver-welcome-${r.p.executionId}`]);
    expect(w.emailRows).toEqual({});
  });

  it("Novu 5xx twice then success: one email; a 4xx is recorded as failed without retrying", async () => {
    const flaky = await deliver({ novuStatuses: [503, 502] }, run({ webhook: null }));
    expect(flaky.outcome.email).toBe("sent");
    expect(flaky.world.emailsSent).toBe(1);
    const q = run({ webhook: null });
    const bad = await deliver({ novuStatuses: [422] }, q);
    expect(bad.outcome.email).toBe("failed");
    expect(bad.world.novuRequests).toHaveLength(1);
    expect(bad.world.emailRows[q.p.executionId]).toMatchObject({ status: "failed", error: 'Novu HTTP 422: {"message":"fake error"}' });
  });

  it("no webhook settings: nothing is opened or posted", async () => {
    const r = run({ email: null });
    const { outcome, world: w } = await deliver({ webhook: null }, r);
    expect(outcome).toEqual({ email: "none", webhook: "not_configured", webhookAttempts: 0 });
    expect(w.deliveries).toEqual({});
  });
});

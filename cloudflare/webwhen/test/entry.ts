// Test Worker: the Deliver Workflow wired to FakeWorld, one Durable Object
// that plays the record store, Email Sending and the webhook receiver, and injects faults.

import type { D1Migration } from "cloudflare:test";
import { DurableObject } from "cloudflare:workers";

import { type MailConfig, NOTIFY_FROM } from "../src/deliver/email";
import type { DeliveryRecords, EmailIntent, EmailSendStatus, Ports, WebhookConfig } from "../src/deliver/ports";
import type { WebhookEvent } from "../src/deliver/webhook";
import { type DeliverEnv, DeliverWorkflow } from "../src/deliver/workflow";
import { type TurnPorts, type TurnResult, type WakePayload, WatchAgent } from "../src/watch/agent";
import type { WatchStore } from "../src/watch/store";
import type { TestJudge } from "./judge-entry";

export { TestJudge } from "./judge-entry";

export interface Env extends DeliverEnv {
  WORLD: DurableObjectNamespace<FakeWorld>;
  DELIVER: Workflow;
  DELIVER_D1: Workflow;
  WATCH: DurableObjectNamespace<TestWatch>;
  TURN: DurableObjectNamespace<TurnWatch>;
  JUDGE: DurableObjectNamespace<TestJudge>;
  DB: D1Database;
  RL_10: RateLimit;
  RL_3: RateLimit;
  RL_5: RateLimit;
  RL_20: RateLimit;
  TEST_MIGRATIONS: D1Migration[];
}

// accept-then-drop: the far side processes the request, then the connection
// fails, as when a step dies after its side effect. after-write: the record is
// written, then the call throws, as when a step dies before it completes.
export type Fault =
  | "mail:accept-then-drop"
  | "hook:accept-then-drop"
  | "records:recordEmail-after-write"
  | "records:recordWebhookAttempt-after-write"
  // Not one-off: the store keeps failing, so the step runs out of retries.
  | "records:recordEmail-down"
  | "records:webhookConfig-down";

export interface WorldSetup {
  delivery: { email: EmailIntent | null; webhook: WebhookEvent | null };
  emailCounts?: { userDay: number; recipientHour: number };
  webhook?: WebhookConfig | null;
  mailErrors?: (string | null)[]; // per send: an Email Sending error code, or null to accept; then accepted
  hookStatuses?: number[]; // consumed per POST; then 200
  faults?: Partial<Record<Fault, number>>; // how many times each fires
  rotateSecretAfterHookPosts?: number;
}

export interface EmailRow {
  executionId: string;
  userId: string;
  taskId: string;
  recipient: string;
  status: EmailSendStatus;
  error: string | null;
  messageId: string | null;
}

export interface AttemptRow {
  attempt: number;
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
  signature: string | null;
  nextRetryAtMs: number | null;
  recordedAtMs: number;
}

export interface State {
  setup: WorldSetup;
  faults: Partial<Record<Fault, number>>;
  mailRequests: { from: { email: string; name: string }; to: string; subject: string; html: string; text: string; headers?: Record<string, string> }[];
  emailsSent: number;
  hookRequests: { headers: Record<string, string>; body: string }[];
  emailRows: Record<string, EmailRow>;
  deliveries: Record<string, { url: string; payload: string; fingerprint: string; attempts: AttemptRow[]; closed: string | null }>;
  webhook: WebhookConfig | null;
}

export class FakeWorld extends DurableObject<Env> implements DeliveryRecords {
  private s: State = FakeWorld.empty({ delivery: { email: null, webhook: null } });

  private static empty(setup: WorldSetup): State {
    return {
      setup,
      faults: { ...setup.faults },
      mailRequests: [],
      emailsSent: 0,
      hookRequests: [],
      emailRows: {},
      deliveries: {},
      webhook: setup.webhook ?? null,
    };
  }

  reset(setup: WorldSetup): void {
    this.s = FakeWorld.empty(setup);
  }

  snapshot(): State {
    return structuredClone(this.s);
  }

  private fire(fault: Fault): boolean {
    const left = this.s.faults[fault] ?? 0;
    if (left <= 0) return false;
    this.s.faults[fault] = left - 1;
    return true;
  }

  // --- DeliveryRecords ---

  async loadDelivery(): Promise<{ email: EmailIntent | null; webhook: WebhookEvent | null }> {
    return this.s.setup.delivery;
  }

  async emailCounts(): Promise<{ userDay: number; recipientHour: number }> {
    return this.s.setup.emailCounts ?? { userDay: 0, recipientHour: 0 };
  }

  async recordEmail(r: EmailRow): Promise<void> {
    if (this.fire("records:recordEmail-down")) throw new Error("injected: record store down");
    this.s.emailRows[r.executionId] ??= r;
    if (this.fire("records:recordEmail-after-write")) throw new Error("injected: died after writing the email row");
  }

  async webhookConfig(): Promise<WebhookConfig | null> {
    if (this.fire("records:webhookConfig-down")) throw new Error("injected: record store down");
    return this.s.webhook;
  }

  async openWebhook(d: { executionId: string; url: string; payload: string; fingerprint: string }): Promise<{ fingerprint: string; state: "open" | "delivered" | "failed" }> {
    const row = (this.s.deliveries[d.executionId] ??= { url: d.url, payload: d.payload, fingerprint: d.fingerprint, attempts: [], closed: null });
    const state = row.attempts.some((a) => a.ok) ? "delivered" : row.closed !== null || row.attempts.some((a) => !a.ok && a.nextRetryAtMs === null) ? "failed" : "open";
    return { fingerprint: row.fingerprint, state };
  }

  async recordWebhookAttempt(a: Omit<AttemptRow, "recordedAtMs"> & { executionId: string }): Promise<void> {
    const delivery = this.s.deliveries[a.executionId];
    if (!delivery) throw new Error("attempt recorded before the delivery was opened");
    if (!delivery.attempts.some((x) => x.attempt >= a.attempt)) {
      const { executionId: _, ...row } = a;
      delivery.attempts.push({ ...row, recordedAtMs: Date.now() });
    }
    if (this.fire("records:recordWebhookAttempt-after-write")) throw new Error("injected: died after writing the attempt");
  }

  async closeWebhook(executionId: string, error: string): Promise<void> {
    const delivery = this.s.deliveries[executionId];
    if (delivery && delivery.closed === null && !delivery.attempts.some((a) => a.ok)) delivery.closed = error;
  }

  // --- Email Sending and the webhook receiver ---

  async fetch(request: Request): Promise<Response> {
    return this.hook(request);
  }

  async mail(m: { from: { email: string; name: string }; to: string; subject: string; html: string; text: string; headers?: Record<string, string> }): Promise<string | null> {
    this.s.mailRequests.push(m);
    const code = this.s.setup.mailErrors?.shift() ?? null;
    if (code) return code;
    this.s.emailsSent++;
    if (this.fire("mail:accept-then-drop")) return "E_INJECTED_DROP";
    return null;
  }

  private async hook(request: Request): Promise<Response> {
    this.s.hookRequests.push({ headers: Object.fromEntries(request.headers), body: await request.text() });
    const rotateAfter = this.s.setup.rotateSecretAfterHookPosts;
    if (rotateAfter !== undefined && this.s.hookRequests.length === rotateAfter && this.s.webhook) {
      this.s.webhook = { ...this.s.webhook, secret: "rotated", fingerprint: "rotated" };
    }
    const status = this.s.setup.hookStatuses?.shift() ?? 200;
    if (this.fire("hook:accept-then-drop")) throw new Error("injected: connection reset after the receiver got it");
    return new Response(status < 300 ? "ok" : "receiver error", { status });
  }
}

export class TestDeliverWorkflow extends DeliverWorkflow<Env> {
  protected ports(): Ports {
    const world = this.env.WORLD.get(this.env.WORLD.idFromName("world"));
    return {
      records: {
        loadDelivery: () => world.loadDelivery(),
        emailCounts: () => world.emailCounts(),
        recordEmail: (r) => world.recordEmail(r),
        webhookConfig: () => world.webhookConfig(),
        openWebhook: (d) => world.openWebhook(d),
        recordWebhookAttempt: (a) => world.recordWebhookAttempt(a),
        closeWebhook: (id, error) => world.closeWebhook(id, error),
      },
      fetch: (input, init) => world.fetch(new Request(input, init)),
      mail: worldMail(world),
      unsubscribeUrl: async () => null,
      now: () => Date.now(),
    };
  }
}

// Email Sending on FakeWorld: an error code comes back as a thrown error with
// that code, as the binding throws.
function worldMail(world: DurableObjectStub<FakeWorld>): MailConfig {
  return {
    from: NOTIFY_FROM,
    redirectTo: null,
    mailer: {
      async send(m) {
        const code = await world.mail(m);
        if (code) throw Object.assign(new Error(`send failed: ${code}`), { code });
        return { messageId: "fake-message-id" };
      },
    },
  };
}

// The production ports (D1 records), with Email Sending and the receivers on FakeWorld.
export class D1DeliverWorkflow extends DeliverWorkflow<Env> {
  protected ports(): Ports {
    const world = this.env.WORLD.get(this.env.WORLD.idFromName("world"));
    return {
      ...super.ports(),
      fetch: (input, init) => world.fetch(new Request(input, init)),
      mail: worldMail(world),
    };
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response("test worker");
  },
} satisfies ExportedHandler<Env>;

// --- Watch runtime ---------------------------------------------------------

// One scripted turn: a result, an error, or a turn that never returns (to be
// cut off by eviction). An empty script returns { nextRun: null }.
export type TurnStep = TurnResult | "throw" | "hang";

export interface Faults {
  storeDown?: boolean; // every D1 call fails
  storeDelayMs?: number; // the kill-switch read is slow
  pendingWakesFails?: boolean; // the health check cannot ask this object
}

export class TestWatch extends WatchAgent<Env> {
  private faults: Faults = {};

  async script(steps: TurnStep[]): Promise<void> {
    await this.ctx.storage.put("script", steps);
  }

  // Every turn started, with the run it was for.
  async turns(): Promise<{ dueAtMs: number; startedAtMs: number }[]> {
    return (await this.ctx.storage.get("turns")) ?? [];
  }

  async armed(): Promise<{ id: string; dueAtMs: number; atMs: number } | undefined> {
    return this.ctx.storage.get("armed");
  }

  // Deliver a wake directly, as the scheduler would: for duplicates.
  async deliver(p: WakePayload, scheduleId: string): Promise<void> {
    await this.wake(p, { id: scheduleId } as Parameters<WatchAgent["wake"]>[1]);
  }

  // A second schedule row for the same run, as a duplicate alarm would be.
  async scheduleDuplicate(p: WakePayload): Promise<string> {
    return (await this.schedule(new Date(p.atMs), "wake", p)).id;
  }

  async setFaults(faults: Faults): Promise<void> {
    this.faults = faults;
  }

  // The state an eviction between recording a finished run and arming its
  // successor leaves behind.
  async cutAfterFinish(): Promise<void> {
    const armed = await this.armed();
    await this.ctx.storage.put("lastDueAtMs", armed!.dueAtMs);
    await this.ctx.storage.delete("inTurn");
  }

  async pendingWakes(): Promise<WakePayload[]> {
    if (this.faults.pendingWakesFails) throw new Error("injected: object unavailable");
    return super.pendingWakes();
  }

  protected store(): WatchStore {
    const real = super.store();
    const f = this.faults;
    if (f.storeDown) {
      const down = () => Promise.reject(new Error("injected: D1 unreachable"));
      return { paused: down, mirrorNextRun: down };
    }
    return {
      paused: async () => {
        if (f.storeDelayMs) await new Promise((r) => setTimeout(r, f.storeDelayMs));
        return real.paused();
      },
      mirrorNextRun: (id, at) => real.mirrorNextRun(id, at),
    };
  }

  protected async turn(_taskId: string, dueAtMs: number): Promise<TurnResult> {
    const turns = await this.turns();
    turns.push({ dueAtMs, startedAtMs: Date.now() });
    await this.ctx.storage.put("turns", turns);
    const [step, ...rest] = (await this.ctx.storage.get<TurnStep[]>("script")) ?? [];
    await this.ctx.storage.put("script", rest);
    if (step === "hang") return new Promise<never>(() => {});
    if (step === "throw") throw new Error("injected: turn failed");
    return step ?? { nextRun: null };
  }
}

// --- The real turn -----------------------------------------------------------

// The production turn against D1, the scripted TestJudge and the Deliver
// Workflow wired to FakeWorld, with faults on its ports. Faults live in memory,
// so an eviction clears them, as a restart would.
export interface TurnFaults {
  judgeError?: string; // the judge call throws this
  judgeHang?: boolean; // the judge never answers
  hangAfterDeliver?: boolean; // delivery starts, then the turn is stuck
  budgetMs?: number;
  graceMs?: number;
  hangAfterRecord?: boolean; // the result is written, then the turn is stuck
  recordFailureDown?: boolean;
  mergeDown?: boolean;
  deliverFails?: boolean;
}

export class TurnWatch extends WatchAgent<Env> {
  private f: TurnFaults = {};

  async setTurnFaults(f: TurnFaults): Promise<void> {
    this.f = f;
  }

  async current(): Promise<unknown> {
    return this.ctx.storage.get("run");
  }

  protected turnBudgetMs(): number {
    return this.f.budgetMs ?? super.turnBudgetMs();
  }

  protected judgeGraceMs(): number {
    return this.f.graceMs ?? super.judgeGraceMs();
  }

  protected turnPorts(): TurnPorts {
    const real = super.turnPorts();
    const f = this.f;
    const records = real.records;
    return {
      records: {
        openExecution: (...a) => records.openExecution(...a),
        loadTask: (id) => records.loadTask(id),
        history: (id, n) => records.history(id, n),
        lastNotification: (id) => records.lastNotification(id),
        recordSuccess: async (...a) => {
          await records.recordSuccess(...a);
          if (f.hangAfterRecord) await new Promise<never>(() => {});
        },
        rename: (...a) => records.rename(...a),
        // The real merge logs and returns on a D1 error; so does this one.
        mergeResult: (...a) => (f.mergeDown ? Promise.resolve() : records.mergeResult(...a)),
        recordFailure: (r) => (f.recordFailureDown ? Promise.reject(new Error("injected: D1 unreachable")) : records.recordFailure(r)),
        finishedRun: (...a) => records.finishedRun(...a),
        startManual: (...a) => records.startManual(...a),
      },
      judge: (taskId) => {
        if (f.judgeError) {
          const message = f.judgeError;
          return { judge: () => Promise.reject(new Error(message)) };
        }
        if (f.judgeHang) return { judge: () => new Promise<never>(() => {}) };
        return real.judge(taskId);
      },
      deliver: async (p) => {
        if (f.deliverFails) throw new Error("injected: workflow binding unavailable");
        await real.deliver(p);
        if (f.hangAfterDeliver) await new Promise<never>(() => {});
      },
    };
  }
}

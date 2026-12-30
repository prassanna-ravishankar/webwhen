// Deliver: one Workflow instance per watch run (instance id = execution id),
// started after the run's records are written. Email and webhook run as
// independent branches: a failure in one never stops the other, and neither
// waits for the other. Within a branch, each side effect and each record write
// is its own step, so a finished step is never repeated.
//
// Webhook attempts follow the Python service: an immediate attempt, then
// retries after 60, 300 and 900 seconds (step.sleep), four attempts in all.
// Each attempt re-reads the webhook settings and stops if they changed. If a
// step gives up (its own retries exhausted), a final record says so, so no
// delivery is left looking pending.
//
// Side effects are at least once at the network boundary: a step that dies
// after the far side got the request is run again. Email Sending has no
// idempotency key, so such an email goes out twice; the webhook carries
// X-Webwhen-Delivery (the execution id) for receivers to dedupe on.
// Record writes are idempotent. Instance ids dedupe starts only within the
// Workflow's retention window.
//
// Params hold ids only. Recipient, payloads and webhook settings are read from
// the record store in steps marked sensitive, so they stay out of the
// instance's stored params and step outputs.
//
// Not carried over: the Python job's `notification_failed` flag for a failed
// send. The delivery records hold each channel's outcome; the turn sets the
// flag only when this Workflow could not be started at all.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import { type MailConfig, type Mailer, NOTIFY_FROM, RetryableEmailError, renderConditionMet, renderWelcome, sendEmail } from "./email";
import { unsubscribeUrl } from "./unsubscribe";
import { D1DeliveryRecords, DEFAULT_DELIVERY_CONFIG } from "./records";
import type { EmailIntent, Ports } from "./ports";
import { postWebhook, webhookBody } from "./webhook";

export type { EmailIntent } from "./ports";

export const WEBHOOK_RETRY_DELAYS_S = [60, 300, 900] as const;
const WEBHOOK_ATTEMPTS = WEBHOOK_RETRY_DELAYS_S.length + 1;
const DAILY_USER_LIMIT = 100;
const HOURLY_RECIPIENT_LIMIT = 10;

export interface DeliverParams {
  executionId: string;
  taskId: string;
  userId: string;
}

export type EmailOutcome = "sent" | "skipped" | "failed" | "limited" | "none";
export type WebhookOutcome = "delivered" | "failed" | "config_changed" | "not_configured" | "abandoned" | "none";

export interface DeliverOutcome {
  email: EmailOutcome;
  webhook: WebhookOutcome;
  webhookAttempts: number;
}

type EmailStepResult = { status: "sent"; messageId: string | null } | { status: "skipped" } | { status: "failed" | "limited"; error: string };

type AttemptStepResult =
  | { kind: "delivered" | "failed"; httpStatus: number | null; error: string | null; signature: string }
  | { kind: "config_changed" };

export interface DeliverEnv {
  DB?: D1Database;
  // Cloudflare Email Sending, from notify@mail.webwhen.ai.
  EMAIL?: Mailer;
  // "1" in production only: email goes to its recipients. Anywhere else every
  // email goes to ALERT_TO instead (or nowhere without it).
  EMAIL_TO_RECIPIENTS?: string;
  ALERT_TO?: string;
  FRONTEND_URL?: string;
  // For the unsubscribe link in watch emails.
  API_URL?: string;
  UNSUBSCRIBE_SECRET?: string;
}

const SENSITIVE = { sensitive: "output" } as const;

// email:send retries after its first try; ctx.attempt counts from 1.
const EMAIL_SEND_RETRIES = 4;

export class DeliverWorkflow<E extends DeliverEnv = DeliverEnv> extends WorkflowEntrypoint<E, DeliverParams> {
  // Records live in D1. Without a DB binding the Workflow refuses to run
  // rather than deliver unrecorded. Without the EMAIL binding, email is skipped
  // (and recorded so), as the Python service does without Novu.
  protected ports(): Ports {
    const env = this.env;
    if (!env.DB) throw new Error("DeliverWorkflow: no DB binding for delivery records");
    return {
      records: new D1DeliveryRecords(env.DB, { frontendUrl: env.FRONTEND_URL || DEFAULT_DELIVERY_CONFIG.frontendUrl }),
      fetch: (input, init) => fetch(input, init),
      mail: mailConfig(env, NOTIFY_FROM),
      unsubscribeUrl: (userId) => unsubscribeUrl(env.API_URL, env.UNSUBSCRIBE_SECRET, userId),
      now: () => Date.now(),
    };
  }

  async run(event: WorkflowEvent<DeliverParams>, step: WorkflowStep): Promise<DeliverOutcome> {
    const p = event.payload;
    // Which channels this run has; content is reloaded inside each step.
    const channels = await step.do("load", async () => {
      const d = await this.ports().records.loadDelivery(p.executionId);
      return { email: d.email !== null, webhook: d.webhook !== null };
    });
    const [email, webhook] = await Promise.all([
      channels.email ? this.deliverEmail(p, step) : ("none" as const),
      channels.webhook ? this.deliverWebhook(p, step) : { webhook: "none" as const, webhookAttempts: 0 },
    ]);
    return { email, ...webhook };
  }

  private async deliverEmail(p: DeliverParams, step: WorkflowStep): Promise<EmailOutcome> {
    // null: nothing was due by the time of the send, so there is nothing to record.
    let kind: EmailIntent["kind"] | null = "condition_met";
    let result: EmailStepResult;
    try {
      const sent = await step.do(
        "email:send",
        { retries: { limit: EMAIL_SEND_RETRIES, delay: "30 seconds", backoff: "exponential" }, timeout: "2 minutes" },
        async (ctx): Promise<EmailStepResult & { kind: EmailIntent["kind"] | null }> => {
          const ports = this.ports();
          const email = (await ports.records.loadDelivery(p.executionId)).email;
          // Turned off since the load step: by an opt-out, most likely.
          if (!email) return { kind: null, status: "skipped" };
          // Limits are checked before the first send only: on a retry the first
          // try may already have sent, and its record is not written yet.
          if (email.kind === "condition_met" && ctx.attempt === 1) {
            const counts = await ports.records.emailCounts(p.userId, email.recipient, ports.now());
            if (counts.userDay >= DAILY_USER_LIMIT) {
              return { kind: email.kind, status: "limited", error: "Daily notification limit reached (100/day)" };
            }
            if (counts.recipientHour >= HOURLY_RECIPIENT_LIMIT) {
              return { kind: email.kind, status: "limited", error: "Too many notifications to this address (max 10/hour)" };
            }
          }
          const unsubscribe = await ports.unsubscribeUrl(p.userId);
          const content = email.kind === "welcome" ? renderWelcome(email.payload, unsubscribe) : renderConditionMet(email.payload, unsubscribe);
          let r: Awaited<ReturnType<typeof sendEmail>>;
          try {
            r = await sendEmail(ports.mail, email.recipient, content);
          } catch (e) {
            // The last try returns the failure with its kind, so a welcome
            // email that runs out of retries is still not recorded.
            if (!(e instanceof RetryableEmailError) || ctx.attempt <= EMAIL_SEND_RETRIES) throw e;
            r = { status: "failed", error: e.message };
          }
          return { kind: email.kind, ...r };
        },
      );
      kind = sent.kind;
      result = sent;
    } catch (e) {
      // The step itself failed (the record store, say) on every try.
      result = { status: "failed", error: (e as Error).message };
    }
    // Welcome emails and limited sends are not recorded, as today; a limited
    // send must not count toward the limits.
    if (kind === "condition_met" && result.status !== "limited") {
      const status = result.status === "sent" ? "success" : result.status;
      const error = "error" in result ? result.error : null;
      // ?? null: an email:send output stored before message ids has none.
      const messageId = result.status === "sent" ? (result.messageId ?? null) : null;
      try {
        await step.do("email:record", async () => {
          const ports = this.ports();
          const email = (await ports.records.loadDelivery(p.executionId, { ignoreOptOut: true })).email;
          await ports.records.recordEmail({
            executionId: p.executionId,
            userId: p.userId,
            taskId: p.taskId,
            // Reloaded, not carried: step outputs never hold the address. A
            // recipient change between the two steps is recorded as the new one.
            recipient: email?.recipient ?? "",
            status,
            error,
            messageId,
          });
        });
      } catch {
        // The email went out (or failed) regardless; the record store is
        // down. The Workflow instance's step results hold the outcome.
      }
    }
    return result.status;
  }

  private async deliverWebhook(p: DeliverParams, step: WorkflowStep): Promise<Pick<DeliverOutcome, "webhook" | "webhookAttempts">> {
    let opened: { fingerprint: string; state: "open" | "delivered" | "failed" } | null;
    try {
      // The output is the fingerprint only: hook URLs can carry credentials.
      opened = await step.do("webhook:open", async () => {
        const ports = this.ports();
        const [delivery, config] = await Promise.all([
          ports.records.loadDelivery(p.executionId),
          ports.records.webhookConfig(p.taskId),
        ]);
        if (!config || !delivery.webhook) return null;
        // The stored row decides: a repeat open (a retried step, or a later
        // instance for the same execution) keeps the first settings and state.
        return ports.records.openWebhook({
          executionId: p.executionId,
          taskId: p.taskId,
          url: config.url,
          payload: webhookBody(delivery.webhook),
          fingerprint: config.fingerprint,
        });
      });
    } catch {
      return { webhook: "abandoned", webhookAttempts: 0 };
    }
    if (!opened) return { webhook: "not_configured", webhookAttempts: 0 };
    // Already finished by an earlier instance: never post again.
    if (opened.state !== "open") return { webhook: opened.state, webhookAttempts: 0 };

    for (let n = 1; n <= WEBHOOK_ATTEMPTS; n++) {
      const last = n === WEBHOOK_ATTEMPTS;
      const delayS = last ? null : WEBHOOK_RETRY_DELAYS_S[n - 1];
      let result: AttemptStepResult;
      try {
        result = await step.do(
          `webhook:attempt-${n}`,
          // These retries cover a step that died, not an HTTP failure: an HTTP
          // failure is a result, and waits for the next scheduled attempt.
          { retries: { limit: 2, delay: "10 seconds", backoff: "constant" }, timeout: "1 minute", ...SENSITIVE },
          async (): Promise<AttemptStepResult> => {
            const ports = this.ports();
            const [delivery, config] = await Promise.all([
              ports.records.loadDelivery(p.executionId),
              ports.records.webhookConfig(p.taskId),
            ]);
            if (!config || !delivery.webhook || config.fingerprint !== opened.fingerprint) {
              return { kind: "config_changed" };
            }
            const r = await postWebhook(ports, config, webhookBody(delivery.webhook), delivery.webhook);
            return { kind: r.ok ? "delivered" : "failed", httpStatus: r.httpStatus, error: r.error, signature: r.signature };
          },
        );
      } catch {
        await this.abandon(p, n, step);
        return { webhook: "abandoned", webhookAttempts: n };
      }
      const ok = result.kind === "delivered";
      const changed = result.kind === "config_changed";
      const detail =
        result.kind === "config_changed"
          ? { httpStatus: null, error: "Webhook configuration changed or removed", signature: null }
          : { httpStatus: result.httpStatus, error: result.error, signature: result.signature };
      try {
        await step.do(`webhook:record-${n}`, async () => {
          const ports = this.ports();
          await ports.records.recordWebhookAttempt({
            executionId: p.executionId,
            attempt: n,
            ok,
            ...detail,
            nextRetryAtMs: ok || changed || delayS === null ? null : ports.now() + delayS * 1000,
          });
        });
      } catch {
        await this.abandon(p, n, step);
        return { webhook: "abandoned", webhookAttempts: n };
      }
      if (result.kind !== "failed") return { webhook: result.kind, webhookAttempts: changed ? n - 1 : n };
      if (delayS !== null) await step.sleep(`webhook:wait-${n}`, `${delayS} seconds`);
    }
    return { webhook: "failed", webhookAttempts: WEBHOOK_ATTEMPTS };
  }

  // A step gave up: write a final record so the delivery does not look
  // pending. If this fails too, the instance errors and the record store's
  // own expiry (as for today's leases) has to close it.
  private async abandon(p: DeliverParams, attempt: number, step: WorkflowStep): Promise<void> {
    await step.do(`webhook:abandon-${attempt}`, async () => {
      await this.ports().records.closeWebhook(p.executionId, "Delivery attempt failed; outcome unknown");
    });
  }
}

// Start delivery for a run. A later start for the same execution (a retried
// run, a duplicate message) returns the existing instance instead of a new one.
export async function startDelivery(workflow: Workflow<DeliverParams>, params: DeliverParams): Promise<WorkflowInstance> {
  try {
    return await workflow.create({ id: params.executionId, params });
  } catch (createError) {
    try {
      return await workflow.get(params.executionId);
    } catch {
      throw createError;
    }
  }
}

// The mail settings from the environment. Fail closed: only with
// EMAIL_TO_RECIPIENTS="1" (production's vars) does email reach its
// recipients; otherwise every email goes to ALERT_TO, or none is sent.
export function mailConfig(env: Pick<DeliverEnv, "EMAIL" | "EMAIL_TO_RECIPIENTS" | "ALERT_TO">, from: MailConfig["from"]): MailConfig {
  const mailer = env.EMAIL ?? null;
  if (env.EMAIL_TO_RECIPIENTS === "1") return { mailer, from, redirectTo: null };
  return env.ALERT_TO ? { mailer, from, redirectTo: env.ALERT_TO } : { mailer: null, from, redirectTo: null };
}

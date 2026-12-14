// Deliver: one Workflow instance per watch run (instance id = execution id),
// started after the run's records are written. It sends the email and the
// webhook as separate steps, so a finished step is never repeated: a webhook
// that fails and retries does not send the email again.
//
// Webhook attempts follow the Python service: an immediate attempt, then
// retries after 60, 300 and 900 seconds (step.sleep), four attempts in all.
// Each attempt re-reads the webhook settings and stops if they changed.
//
// Side effects are at least once at the network boundary: a step that dies
// after the receiver got the request is run again. The Novu trigger carries an
// Idempotency-Key and transactionId from the execution id, and the webhook
// carries X-Webwhen-Delivery (the execution id) for receivers to dedupe on.
// Record writes are separate steps and idempotent.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import { triggerNovu } from "./novu";
import type { Ports } from "./ports";
import { postWebhook, type WebhookEvent, webhookBody } from "./webhook";

export const WEBHOOK_RETRY_DELAYS_S = [60, 300, 900] as const;
const DAILY_USER_LIMIT = 100;
const HOURLY_RECIPIENT_LIMIT = 10;

export interface EmailIntent {
  // condition_met is limited and recorded in notification_sends; welcome is
  // neither, as today.
  kind: "condition_met" | "welcome";
  workflowId: string; // the Novu workflow
  recipient: string;
  payload: Record<string, unknown>;
}

export interface DeliverParams {
  executionId: string;
  taskId: string;
  userId: string;
  email?: EmailIntent;
  webhook?: WebhookEvent;
}

export interface DeliverOutcome {
  email: "sent" | "skipped" | "failed" | "limited" | "none";
  webhook: "delivered" | "failed" | "config_changed" | "not_configured" | "none";
  webhookAttempts: number;
}

type EmailStepResult =
  | { status: "sent" | "skipped" }
  | { status: "failed" | "limited"; error: string };

type AttemptStepResult =
  | { kind: "delivered" | "failed"; httpStatus: number | null; error: string | null; signature: string }
  | { kind: "config_changed" };

export interface DeliverEnv {
  NOVU_API_URL?: string;
  NOVU_SECRET_KEY?: string;
}

export class DeliverWorkflow<E extends DeliverEnv = DeliverEnv> extends WorkflowEntrypoint<E, DeliverParams> {
  // The record store is chosen with the database (D1 or Postgres); until then
  // the production Workflow refuses to run rather than deliver unrecorded.
  protected ports(): Ports {
    throw new Error("DeliverWorkflow: no DeliveryRecords implementation is bound yet");
  }

  async run(event: WorkflowEvent<DeliverParams>, step: WorkflowStep): Promise<DeliverOutcome> {
    const p = event.payload;
    const outcome: DeliverOutcome = { email: "none", webhook: "none", webhookAttempts: 0 };
    if (p.email) outcome.email = await this.deliverEmail(p, p.email, step);
    if (p.webhook) Object.assign(outcome, await this.deliverWebhook(p, p.webhook, step));
    return outcome;
  }

  private async deliverEmail(p: DeliverParams, email: EmailIntent, step: WorkflowStep) {
    let result: EmailStepResult;
    try {
      result = await step.do(
        "email:send",
        { retries: { limit: 4, delay: "30 seconds", backoff: "exponential" }, timeout: "2 minutes" },
        async (): Promise<EmailStepResult> => {
          const ports = this.ports();
          if (email.kind === "condition_met") {
            const counts = await ports.records.emailCounts(p.userId, email.recipient, ports.now());
            if (counts.userDay >= DAILY_USER_LIMIT) {
              return { status: "limited", error: "Daily notification limit reached (100/day)" };
            }
            if (counts.recipientHour >= HOURLY_RECIPIENT_LIMIT) {
              return { status: "limited", error: "Too many notifications to this address (max 10/hour)" };
            }
          }
          const key = `deliver-${email.kind}-${p.executionId}`;
          const sent = await triggerNovu(ports, key, email.workflowId, email.recipient, email.payload);
          return sent.status === "failed" ? { status: "failed", error: sent.error } : { status: sent.status };
        },
      );
    } catch (e) {
      // Retries exhausted on a retryable error.
      result = { status: "failed", error: (e as Error).message };
    }
    // Limited sends are not recorded (as today), so they don't count toward the limits.
    if (email.kind === "condition_met" && result.status !== "limited") {
      const status = result.status === "sent" ? "success" : result.status;
      const error = "error" in result ? result.error : null;
      await step.do("email:record", async () => {
        await this.ports().records.recordEmail({
          executionId: p.executionId,
          userId: p.userId,
          taskId: p.taskId,
          recipient: email.recipient,
          status,
          error,
        });
      });
    }
    return result.status;
  }

  private async deliverWebhook(
    p: DeliverParams,
    event: WebhookEvent,
    step: WorkflowStep,
  ): Promise<Pick<DeliverOutcome, "webhook" | "webhookAttempts">> {
    const body = webhookBody(event);
    // The step result holds no secret: step results are stored in the instance.
    const opened = await step.do("webhook:open", async () => {
      const ports = this.ports();
      const config = await ports.records.webhookConfig(p.taskId);
      if (!config) return null;
      await ports.records.openWebhook({
        executionId: p.executionId,
        taskId: p.taskId,
        url: config.url,
        payload: body,
        fingerprint: config.fingerprint,
      });
      return { url: config.url, fingerprint: config.fingerprint };
    });
    if (!opened) return { webhook: "not_configured", webhookAttempts: 0 };

    const attempts = WEBHOOK_RETRY_DELAYS_S.length + 1;
    for (let n = 1; n <= attempts; n++) {
      const result = await step.do(
        `webhook:attempt-${n}`,
        // These retries cover a step that died, not an HTTP failure: an HTTP
        // failure is a result, and waits for the next scheduled attempt.
        { retries: { limit: 2, delay: "10 seconds", backoff: "constant" }, timeout: "1 minute" },
        async (): Promise<AttemptStepResult> => {
          const ports = this.ports();
          const config = await ports.records.webhookConfig(p.taskId);
          if (!config || config.url !== opened.url || config.fingerprint !== opened.fingerprint) {
            return { kind: "config_changed" };
          }
          const r = await postWebhook(ports, config, body, event);
          return { kind: r.ok ? "delivered" : "failed", httpStatus: r.httpStatus, error: r.error, signature: r.signature };
        },
      );
      const last = n === attempts;
      await step.do(`webhook:record-${n}`, async () => {
        const ports = this.ports();
        const changed = result.kind === "config_changed";
        const ok = result.kind === "delivered";
        await ports.records.recordWebhookAttempt({
          executionId: p.executionId,
          attempt: n,
          ok,
          httpStatus: changed ? null : result.httpStatus,
          error: changed ? "Webhook configuration changed or removed" : result.error,
          signature: changed ? null : result.signature,
          nextRetryAtMs: ok || changed || last ? null : ports.now() + WEBHOOK_RETRY_DELAYS_S[n - 1] * 1000,
        });
      });
      if (result.kind !== "failed") {
        return { webhook: result.kind, webhookAttempts: result.kind === "config_changed" ? n - 1 : n };
      }
      if (!last) await step.sleep(`webhook:wait-${n}`, `${WEBHOOK_RETRY_DELAYS_S[n - 1]} seconds`);
    }
    return { webhook: "failed", webhookAttempts: attempts };
  }
}

// Start delivery for a run. A second start for the same execution (a retried
// run, a duplicate message) returns the existing instance instead of a new one.
export async function startDelivery(
  workflow: Workflow<DeliverParams>,
  params: DeliverParams,
): Promise<WorkflowInstance> {
  try {
    return await workflow.create({ id: params.executionId, params });
  } catch (e) {
    if (/already exists/i.test((e as Error).message)) return workflow.get(params.executionId);
    throw e;
  }
}

// What the Deliver Workflow needs from the outside world. The record store is
// an interface so the Workflow does not depend on where records live (D1 or
// Postgres); tests swap in fakes for all of it.

export interface WebhookConfig {
  url: string;
  secret: string;
  headers: Record<string, string>;
  // Opaque hash of url, secret, headers and their source. A change between
  // attempts (rotation, removal) stops further attempts.
  fingerprint: string;
}

import type { MailConfig } from "./email";
import type { WebhookEvent } from "./webhook";

export type EmailSendStatus = "success" | "skipped" | "failed";

export interface EmailIntent {
  // condition_met is limited and recorded in notification_sends; welcome is
  // neither, as today.
  kind: "condition_met" | "welcome";
  recipient: string;
  payload: Record<string, unknown>;
}

export interface DeliveryRecords {
  // What this execution delivers, built from its stored records. Read again in
  // each step rather than carried in Workflow params, which persist in the
  // instance. null means the channel is off for this run. ignoreOptOut is for
  // recording an email already sent when its user has opted out since.
  loadDelivery(executionId: string, opts?: { ignoreOptOut?: boolean }): Promise<{ email: EmailIntent | null; webhook: WebhookEvent | null }>;
  // notification_sends rows of any status in the last day for the user, and in
  // the last hour to the recipient, verification emails excluded: the spam
  // limits, counted as Python counts them.
  emailCounts(userId: string, recipient: string, nowMs: number): Promise<{ userDay: number; recipientHour: number }>;
  // One notification_sends row per execution. Idempotent: a repeat call for
  // the same execution changes nothing.
  recordEmail(r: {
    executionId: string;
    userId: string;
    taskId: string;
    recipient: string;
    status: EmailSendStatus;
    error: string | null;
    // The Email Sending message id of a sent email, else null.
    messageId: string | null;
  }): Promise<void>;
  // The task's webhook settings as they are now, task over user, or null when
  // webhooks are off or incomplete.
  webhookConfig(taskId: string): Promise<WebhookConfig | null>;
  // One webhook_deliveries row per execution, holding the immutable event.
  // Idempotent per execution: a repeat open changes nothing and returns the
  // stored row's fingerprint and state, which attempts are checked against.
  openWebhook(d: { executionId: string; taskId: string; url: string; payload: string; fingerprint: string }): Promise<{
    fingerprint: string;
    state: "open" | "delivered" | "failed";
  }>;
  // The outcome of attempt N. Idempotent per (execution, attempt); an attempt
  // never overwrites a later one. nextRetryAtMs null with ok false is final.
  recordWebhookAttempt(a: {
    executionId: string;
    attempt: number;
    ok: boolean;
    httpStatus: number | null;
    error: string | null;
    signature: string | null;
    nextRetryAtMs: number | null;
  }): Promise<void>;
  // Close the delivery as failed with no further retries (a step gave up).
  // Idempotent; a delivery already delivered or closed stays as it is.
  closeWebhook(executionId: string, error: string): Promise<void>;
}

export interface Ports {
  records: DeliveryRecords;
  fetch: (input: Request | string, init?: RequestInit) => Promise<Response>;
  mail: MailConfig;
  // The link that turns this user's watch emails off, or null when unset.
  unsubscribeUrl(userId: string): Promise<string | null>;
  now(): number;
}

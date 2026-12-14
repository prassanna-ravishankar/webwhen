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

export type EmailSendStatus = "success" | "skipped" | "failed";

export interface DeliveryRecords {
  // Condition-met sends in the last day for the user and in the last hour to
  // the recipient, verification emails excluded (the spam limits).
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
  }): Promise<void>;
  // The task's webhook settings as they are now, task over user, or null when
  // webhooks are off or incomplete.
  webhookConfig(taskId: string): Promise<WebhookConfig | null>;
  // One webhook_deliveries row per execution, holding the immutable event.
  // Idempotent per execution.
  openWebhook(d: { executionId: string; taskId: string; url: string; payload: string; fingerprint: string }): Promise<void>;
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
}

export interface Ports {
  records: DeliveryRecords;
  fetch: (input: Request | string, init?: RequestInit) => Promise<Response>;
  novu: { apiUrl: string; secretKey: string | null };
  now(): number;
}

// The Deliver Workflow's record store on D1. Each method mirrors the Python
// code it replaces:
// - loadDelivery: scheduler/job.py's notification block, novu_service.py's
//   payloads, and webhook.py build_webhook_payload;
// - emailCounts: email.py check_spam_limits;
// - webhookConfig: webhook_delivery.py resolve_config and its fingerprint;
// - the webhook rows: repositories/webhook.py, one row per execution whose
//   attempt_number, next_retry_at, delivered_at and failed_at carry the outcome.

import { Marked, type RendererObject } from "marked";

import { d1Time } from "../watch/time";
import type { DeliveryRecords, EmailIntent, EmailSendStatus, WebhookConfig } from "./ports";
import type { WebhookEvent } from "./webhook";

export interface DeliveryConfig {
  frontendUrl: string; // FRONTEND_URL
}

export const DEFAULT_DELIVERY_CONFIG: DeliveryConfig = {
  frontendUrl: "https://webwhen.ai",
};

const VERIFICATION_TYPE = "email_verification";
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

interface Row {
  execution_id: string;
  task_id: string;
  completed_at: string | null;
  notification: string | null;
  result: string | null;
  grounding_sources: string | null;
  name: string;
  search_query: string | null;
  condition_description: string | null;
  context: string | null;
  notification_channels: string | null;
  notification_email: string | null;
  email: string;
  verified_notification_emails: string | null;
  email_opted_out_at: string | null;
  earlier_successes: number;
}

function json<T>(raw: string | null, fallback: T, check: (v: unknown) => boolean): T {
  if (raw === null) return fallback;
  try {
    const v = JSON.parse(raw) as unknown;
    return check(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}
const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);

// The email answer's HTML. Python renders it with Python-Markdown: nl2br for
// the welcome email, plus fenced_code and tables for the condition email.
// marked is close but not byte-identical: it escapes quotes and apostrophes as
// entities (the same when rendered), lets a list start right after a line
// without a blank one, and the condition email's GFM also links bare URLs and
// renders ~~strikethrough~~. Plain paragraphs, line breaks, emphasis, links
// and lists separated by blank lines come out the same.
//
// The text comes from the agent, which repeats web content, so the HTML is
// constrained here: raw HTML is shown as text, images as their alt text, and
// a link is a link only when it is http(s), else its text.
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const SAFE: RendererObject = {
  br: () => "<br />\n",
  html: ({ text }) => escapeHtml(text),
  image: ({ text }) => escapeHtml(text),
  link({ href, title, tokens }) {
    const inner = this.parser.parseInline(tokens);
    if (!/^https?:\/\//i.test(href)) return inner;
    return `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${inner}</a>`;
  },
};
const welcomeMarkdown = new Marked({ gfm: false, breaks: true, async: false, renderer: SAFE });
const conditionMarkdown = new Marked({ gfm: true, breaks: true, async: false, renderer: SAFE });

export function mdToHtml(text: string, kind: EmailIntent["kind"] = "condition_met"): string {
  return ((kind === "welcome" ? welcomeMarkdown : conditionMarkdown).parse(text) as string).trimEnd();
}

/** _format_next_run: "%B %d, %Y at %I:%M %p", in the value's own offset. */
export function formatNextRun(value: string | null): string | null {
  const m = value ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value) : null;
  if (!m) return null;
  const hour = Number(m[4]);
  const h12 = String(hour % 12 === 0 ? 12 : hour % 12).padStart(2, "0");
  return `${MONTHS[Number(m[2]) - 1]} ${m[3]}, ${m[1]} at ${h12}:${m[5]} ${hour < 12 ? "AM" : "PM"}`;
}

/** str() of a Python datetime: a space before the time, microseconds only when nonzero. */
function pyStr(d1: string | null): string {
  if (!d1) return "None";
  const micros = d1.slice(20, 26);
  return `${d1.slice(0, 10)} ${d1.slice(11, 19)}${micros === "000000" ? "" : `.${micros}`}+00:00`;
}

/** json.dumps(..., sort_keys=True, separators=(",", ":")) with Python's ASCII escaping. */
export function pyJson(v: unknown): string {
  const sort = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(sort) : isObject(x) ? Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])])) : x;
  return JSON.stringify(sort(v)).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class D1DeliveryRecords implements DeliveryRecords {
  constructor(
    private readonly db: D1Database,
    private readonly config: DeliveryConfig = DEFAULT_DELIVERY_CONFIG,
    private readonly now: () => number = Date.now,
  ) {}

  private taskUrl(taskId: string): string {
    return `${this.config.frontendUrl.replace(/\/+$/, "")}/dashboard/tasks/${encodeURIComponent(taskId)}`;
  }

  async loadDelivery(executionId: string, opts: { ignoreOptOut?: boolean } = {}): Promise<{ email: EmailIntent | null; webhook: WebhookEvent | null }> {
    // The success count is taken as of this run, so a retried step hours
    // later still sees the same first-run answer.
    const row = await this.db
      .prepare(
        `SELECT e.id AS execution_id, e.task_id, e.completed_at, e.notification, e.result, e.grounding_sources,
                t.name, t.search_query, t.condition_description, t.context, t.notification_channels, t.notification_email,
                u.email, u.verified_notification_emails, u.email_opted_out_at,
                (SELECT COUNT(*) FROM task_executions p WHERE p.task_id = e.task_id AND p.status = 'success'
                   AND p.completed_at <= e.completed_at) AS earlier_successes
         FROM task_executions e JOIN tasks t ON t.id = e.task_id JOIN users u ON u.id = t.user_id
         WHERE e.id = ? AND e.status = 'success'`,
      )
      .bind(executionId)
      .first<Row>();
    if (!row || !row.notification) return { email: null, webhook: null };
    // `or ["email"]`: missing and empty both mean email.
    const listed = json<string[]>(row.notification_channels, [], Array.isArray);
    const channels = listed.length > 0 ? listed : ["email"];
    const result = json<Record<string, unknown>>(row.result, {}, isObject);
    const sources = json<{ url?: string; title?: string }[]>(row.grounding_sources, [], Array.isArray);
    // A null next_run runs again 24 h after the run (the fallback rule), so
    // the email names that time rather than null.
    const nextRun =
      typeof result.next_run === "string"
        ? result.next_run
        : row.completed_at
          ? new Date(Date.parse(row.completed_at) + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "+00:00")
          : null;
    const confidence = typeof result.confidence === "number" ? result.confidence : null;
    const evidence = typeof result.evidence === "string" ? result.evidence : "";
    const summary = row.notification || evidence;
    const emailSources = sources.slice(0, 5).map((s) => ({ uri: s.url ?? "", title: s.title ?? "Unknown" }));

    let email: EmailIntent | null = null;
    if (channels.includes("email") && (row.email_opted_out_at === null || opts.ignoreOptOut)) {
      if (row.earlier_successes === 1) {
        email = {
          kind: "welcome",
          recipient: row.email,
          payload: {
            task_name: row.name,
            search_query: row.search_query ?? "",
            answer: mdToHtml(summary, "welcome"),
            condition_met: true,
            grounding_sources: emailSources,
            task_id: row.task_id,
            task_url: this.taskUrl(row.task_id),
            next_run: formatNextRun(nextRun),
          },
        };
      } else {
        const verified = json<string[]>(row.verified_notification_emails, [], Array.isArray);
        const custom = row.notification_email;
        const recipient = custom && custom !== row.email && verified.includes(custom) ? custom : row.email;
        email = {
          kind: "condition_met",
          recipient,
          payload: {
            task_name: row.name,
            search_query: row.search_query ?? "",
            answer: mdToHtml(summary),
            grounding_sources: emailSources,
            task_id: row.task_id,
            task_url: this.taskUrl(row.task_id),
            execution_id: executionId,
            next_run: formatNextRun(nextRun),
            confidence: confidence === null ? null : `${confidence}%`,
          },
        };
      }
    }

    let webhook: WebhookEvent | null = null;
    if (channels.includes("webhook")) {
      // Once opened, the stored event is the event: every attempt sends it.
      const stored = await this.db
        .prepare("SELECT payload FROM webhook_deliveries WHERE execution_id = ? AND config_hash IS NOT NULL")
        .bind(executionId)
        .first<{ payload: string }>();
      if (stored) {
        webhook = JSON.parse(stored.payload) as WebhookEvent;
      } else {
        const data: Record<string, unknown> = {
          task: { id: row.task_id, name: row.name, search_query: row.search_query, condition_description: row.condition_description },
          execution: { id: executionId, notification: row.notification ?? "", completed_at: pyStr(row.completed_at) },
          result: { answer: summary, grounding_sources: sources },
        };
        const context = json<Record<string, unknown> | null>(row.context, null, isObject);
        if (context && Object.keys(context).length > 0) data.context = context;
        webhook = {
          id: executionId,
          event_type: "task.condition_met",
          // Python stamps the send time; the run's completion is that moment, and stays fixed across steps.
          created_at: Math.floor((Date.parse(row.completed_at ?? "") || this.now()) / 1000),
          object: "event",
          api_version: "v1",
          data,
        };
      }
    }
    return { email, webhook };
  }

  async emailCounts(userId: string, recipient: string, nowMs: number): Promise<{ userDay: number; recipientHour: number }> {
    const [day, hour] = await this.db.batch<{ n: number }>([
      this.db
        .prepare("SELECT COUNT(*) AS n FROM notification_sends WHERE user_id = ? AND created_at > ? AND notification_type <> ?")
        .bind(userId, d1Time(nowMs - 86_400_000), VERIFICATION_TYPE),
      this.db
        .prepare("SELECT COUNT(*) AS n FROM notification_sends WHERE recipient_email = ? AND created_at > ? AND notification_type <> ?")
        .bind(recipient, d1Time(nowMs - 3_600_000), VERIFICATION_TYPE),
    ]);
    return { userDay: day.results[0]?.n ?? 0, recipientHour: hour.results[0]?.n ?? 0 };
  }

  async recordEmail(r: {
    executionId: string;
    userId: string;
    taskId: string;
    recipient: string;
    status: EmailSendStatus;
    error: string | null;
    messageId: string | null;
  }): Promise<void> {
    // One row per execution: an existing email row for it means this is a repeat.
    await this.db
      .prepare(
        `INSERT INTO notification_sends (user_id, task_id, execution_id, recipient_email, notification_type, status, error_message, created_at, provider_message_id)
         SELECT ?, ?, ?, ?, 'email', ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM notification_sends WHERE execution_id = ? AND notification_type = 'email')`,
      )
      .bind(r.userId, r.taskId, r.executionId, r.recipient, r.status, r.error, d1Time(this.now()), r.messageId ?? null, r.executionId)
      .run();
  }

  async webhookConfig(taskId: string): Promise<WebhookConfig | null> {
    const t = await this.db
      .prepare(
        `SELECT t.notification_channels, t.webhook_url, t.webhook_secret, t.notifications,
                u.webhook_url AS user_webhook_url, u.webhook_secret AS user_webhook_secret, u.webhook_enabled AS user_webhook_enabled
         FROM tasks t JOIN users u ON u.id = t.user_id WHERE t.id = ?`,
      )
      .bind(taskId)
      .first<{
        notification_channels: string | null;
        webhook_url: string | null;
        webhook_secret: string | null;
        notifications: string;
        user_webhook_url: string | null;
        user_webhook_secret: string | null;
        user_webhook_enabled: number | null;
      }>();
    if (!t) return null;
    if (!json<string[]>(t.notification_channels, [], Array.isArray).includes("webhook")) return null;
    const url = t.webhook_url || t.user_webhook_url;
    const secret = t.webhook_secret || t.user_webhook_secret;
    if (!url || !secret) return null;
    if (!t.webhook_url && !t.user_webhook_enabled) return null;
    const notifications = json<{ type?: string; headers?: Record<string, string> | null }[]>(t.notifications, [], Array.isArray);
    const headers = notifications.find((n) => isObject(n) && n.type === "webhook")?.headers || {};
    const source = [t.webhook_url, t.webhook_secret].map((v) => (v ? "task" : "user")).join(":");
    const fingerprint = await sha256Hex(pyJson([url, secret, headers, source]));
    return { url, secret, headers, fingerprint };
  }

  async openWebhook(d: { executionId: string; taskId: string; url: string; payload: string; fingerprint: string }): Promise<{
    fingerprint: string;
    state: "open" | "delivered" | "failed";
  }> {
    // As enqueue does: a repeat keeps the original row, and reports it.
    const row = await this.db
      .prepare(
        `INSERT INTO webhook_deliveries (task_id, execution_id, webhook_url, payload, config_hash, attempt_number, next_retry_at, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT (execution_id) WHERE config_hash IS NOT NULL DO UPDATE SET execution_id = excluded.execution_id
         RETURNING config_hash, delivered_at, failed_at`,
      )
      .bind(d.taskId, d.executionId, d.url, d.payload, d.fingerprint, d1Time(this.now()), d1Time(this.now()))
      .first<{ config_hash: string; delivered_at: string | null; failed_at: string | null }>();
    if (!row) throw new Error("database: webhook delivery row was not written");
    return { fingerprint: row.config_hash, state: row.delivered_at ? "delivered" : row.failed_at ? "failed" : "open" };
  }

  async recordWebhookAttempt(a: {
    executionId: string;
    attempt: number;
    ok: boolean;
    httpStatus: number | null;
    error: string | null;
    signature: string | null;
    nextRetryAtMs: number | null;
  }): Promise<void> {
    const now = d1Time(this.now());
    // Only an open delivery, and only a newer attempt: a repeat changes nothing.
    await this.db
      .prepare(
        `UPDATE webhook_deliveries SET attempt_number = ?, http_status = ?, error_message = ?, signature = ?,
           delivered_at = ?, failed_at = ?, next_retry_at = ?, lease_token = NULL, leased_until = NULL
         WHERE execution_id = ? AND config_hash IS NOT NULL AND attempt_number < ?
           AND delivered_at IS NULL AND failed_at IS NULL`,
      )
      .bind(
        a.attempt,
        a.httpStatus,
        a.ok ? null : a.error,
        a.signature,
        a.ok ? now : null,
        !a.ok && a.nextRetryAtMs === null ? now : null,
        a.ok || a.nextRetryAtMs === null ? null : d1Time(a.nextRetryAtMs),
        a.executionId,
        a.attempt,
      )
      .run();
  }

  async closeWebhook(executionId: string, error: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE webhook_deliveries SET failed_at = ?, next_retry_at = NULL, error_message = ?, lease_token = NULL, leased_until = NULL
         WHERE execution_id = ? AND config_hash IS NOT NULL AND delivered_at IS NULL AND failed_at IS NULL`,
      )
      .bind(d1Time(this.now()), error, executionId)
      .run();
  }
}

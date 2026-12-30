// Email through Cloudflare Email Sending (the send_email binding EMAIL), in
// place of Novu: the three emails webwhen sends (a condition met, the welcome
// after a watch's first result, a verification code), rendered here from the
// payloads the Novu workflows received.
//
// Errors: a send that can succeed later (rate or daily limit, an internal or
// network error) throws RetryableEmailError for the caller's retries; one
// that cannot (suppressed or invalid recipient, sender not allowed, content
// too large) is a failed result. Unlike Novu there is no idempotency key, so a
// step that dies after the send but before its result is stored sends again
// when it is retried.

// A sender with a display name; the binding takes { email, name } for that.
export interface Sender {
  email: string;
  name: string;
}

export interface Mailer {
  send(message: { from: Sender; to: string; subject: string; html: string; text: string; headers?: Record<string, string> }): Promise<unknown>;
}

export interface MailConfig {
  mailer: Mailer | null;
  from: Sender;
  // Outside production every email goes here instead of to its recipient, so
  // nothing reaches a user. null in production.
  redirectTo: string | null;
}

export const NOTIFY_FROM: Sender = { email: "notify@mail.webwhen.ai", name: "webwhen" };

export type EmailResult = { status: "sent"; messageId: string | null } | { status: "skipped" } | { status: "failed"; error: string };

export class RetryableEmailError extends Error {}

// Error codes after which a retry cannot help.
const FINAL = new Set([
  "E_RECIPIENT_SUPPRESSED",
  "E_RECIPIENT_NOT_ALLOWED",
  "E_RECIPIENT_PLAN_RESTRICTED",
  "E_VALIDATION_ERROR",
  "E_SENDER_NOT_VERIFIED",
  "E_CONTENT_TOO_LARGE",
  "E_TOO_MANY_RECIPIENTS",
]);

export interface Rendered {
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

export async function sendEmail(mail: MailConfig, to: string, content: Rendered): Promise<EmailResult> {
  if (!mail.mailer) return { status: "skipped" };
  const recipient = mail.redirectTo ?? to;
  const subject = mail.redirectTo ? `[staging] ${content.subject}` : content.subject;
  try {
    // Nothing follows the send but its return: in a Workflow step, a send
    // repeats only if the isolate dies between send() and the step's result.
    const sent = (await mail.mailer.send({ from: mail.from, to: recipient, subject, html: content.html, text: content.text, ...(content.headers && { headers: content.headers }) })) as { messageId?: unknown } | undefined;
    return { status: "sent", messageId: typeof sent?.messageId === "string" ? sent.messageId : null };
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    const what = typeof code === "string" ? code : (e as Error).name || "Error";
    if (typeof code === "string" && FINAL.has(code)) return { status: "failed", error: `Email ${what}` };
    // The message can echo the recipient: only the code goes out.
    throw new RetryableEmailError(`Email ${what}`);
  }
}

// --- templates -----------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const str = (v: unknown) => (typeof v === "string" ? v : "");
// A subject is one header line: any run of whitespace, newlines included, is one space.
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

// Plain text from the answer's HTML (rendered from markdown upstream).
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|li|h\d|tr|pre|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface Source {
  uri: string;
  title: string;
}
const sourcesOf = (v: unknown): Source[] =>
  Array.isArray(v) ? v.filter((s) => s && typeof s === "object").map((s) => ({ uri: str(s.uri), title: str(s.title) || "Source" })) : [];
const httpUrl = (u: string) => /^https?:\/\//i.test(u);

const FONT = `font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif`;

export function page(eyebrow: string, title: string, body: string, unsubscribeUrl: string | null = null): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#FAFAF7">
<div style="max-width:600px;margin:0 auto;padding:40px 24px;${FONT};color:#1C1C1E;font-size:16px;line-height:1.65">
<p style="margin:0 0 8px;font-family:ui-monospace,Menlo,monospace;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#9A9AA0">${esc(eyebrow)}</p>
<h1 style="margin:0 0 24px;font-size:24px;line-height:1.2;font-weight:500;color:#0B0B0C">${esc(title)}</h1>
${body}
<p style="margin:40px 0 0;font-size:12px;color:#9A9AA0">webwhen · <a href="https://webwhen.ai/settings/notifications" style="color:#9A9AA0">notification settings</a>${unsubscribeUrl ? ` · <a href="${esc(unsubscribeUrl)}" style="color:#9A9AA0">unsubscribe</a>` : ""}</p>
</div></body></html>`;
}

function sourcesHtml(sources: Source[]): string {
  const items = sources.filter((s) => httpUrl(s.uri));
  if (!items.length) return "";
  return `<p style="margin:24px 0 8px;font-size:14px;color:#6B6B70">Evidence</p><ul style="margin:0;padding-left:20px;font-size:14px">${items
    .map((s) => `<li><a href="${esc(s.uri)}" style="color:#3A3A3D">${esc(s.title)}</a></li>`)
    .join("")}</ul>`;
}

const sourcesText = (sources: Source[]) =>
  sources.filter((s) => httpUrl(s.uri)).length ? `\n\nEvidence:\n${sources.filter((s) => httpUrl(s.uri)).map((s) => `- ${s.title}: ${s.uri}`).join("\n")}` : "";

function button(url: string, label: string): string {
  return httpUrl(url) ? `<p style="margin:32px 0 0"><a href="${esc(url)}" style="display:inline-block;padding:10px 16px;background:#0B0B0C;color:#FFFFFF;border-radius:6px;text-decoration:none;font-size:14px">${esc(label)}</a></p>` : "";
}

// A watch email's way out: the headers behind a mail client's own unsubscribe
// button (RFC 8058), and the plain-text link.
const unsubscribeHeaders = (url: string | null) => (url ? { headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {});
const unsubscribeText = (url: string | null) => (url ? `\nUnsubscribe: ${url}\n` : "");

// The condition was met (Novu's condition-met workflow).
export function renderConditionMet(p: Record<string, unknown>, unsubscribeUrl: string | null = null): Rendered {
  const name = str(p.task_name) || "Your watch";
  const answer = str(p.answer);
  const sources = sourcesOf(p.grounding_sources);
  const meta = [p.confidence ? `Confidence ${str(p.confidence)}` : "", p.next_run ? `Next check ${str(p.next_run)}` : ""].filter(Boolean).join(" · ");
  const html = page(
    "The moment",
    name,
    `<div style="border-left:2px solid #C9582A;padding-left:16px">${answer}</div>${sourcesHtml(sources)}${meta ? `<p style="margin:24px 0 0;font-size:13px;color:#6B6B70">${esc(meta)}</p>` : ""}${button(str(p.task_url), "Open the watch")}`,
    unsubscribeUrl,
  );
  const text = `${name}\n\n${htmlToText(answer)}${sourcesText(sources)}${meta ? `\n\n${meta}` : ""}${p.task_url ? `\n\nOpen the watch: ${str(p.task_url)}` : ""}\n`;
  return { subject: oneLine(name), html, text: text + unsubscribeText(unsubscribeUrl), ...unsubscribeHeaders(unsubscribeUrl) };
}

// The first result of a new watch (Novu's welcome workflow).
export function renderWelcome(p: Record<string, unknown>, unsubscribeUrl: string | null = null): Rendered {
  const name = str(p.task_name) || "Your watch";
  const answer = str(p.answer);
  const sources = sourcesOf(p.grounding_sources);
  const next = p.next_run ? `webwhen checks again ${str(p.next_run)}.` : "webwhen keeps watching.";
  const html = page(
    "Now watching",
    name,
    `<p style="margin:0 0 16px;color:#3A3A3D">Here is what webwhen found on its first look.</p><div>${answer}</div>${sourcesHtml(sources)}<p style="margin:24px 0 0;font-size:14px;color:#6B6B70">${esc(next)}</p>${button(str(p.task_url), "Open the watch")}`,
    unsubscribeUrl,
  );
  const text = `Now watching: ${name}\n\nHere is what webwhen found on its first look.\n\n${htmlToText(answer)}${sourcesText(sources)}\n\n${next}${p.task_url ? `\n\nOpen the watch: ${str(p.task_url)}` : ""}\n`;
  return { subject: oneLine(`Now watching: ${name}`), html, text: text + unsubscribeText(unsubscribeUrl), ...unsubscribeHeaders(unsubscribeUrl) };
}

// A notification address's verification code (Novu's verification workflow).
export function renderVerification(p: { code: string; user_name: string; expires_in_minutes: number }): Rendered {
  const hello = p.user_name ? `Hi ${p.user_name},` : "Hi,";
  const html = page(
    "Verify this address",
    "Your verification code",
    `<p style="margin:0 0 16px;color:#3A3A3D">${esc(hello)} enter this code in webwhen to confirm this address for notifications.</p><p style="margin:0;font-family:ui-monospace,Menlo,monospace;font-size:28px;letter-spacing:0.2em;color:#0B0B0C">${esc(p.code)}</p><p style="margin:16px 0 0;font-size:14px;color:#6B6B70">It expires in ${p.expires_in_minutes} minutes. If you did not ask for it, ignore this email.</p>`,
  );
  const text = `${hello} enter this code in webwhen to confirm this address for notifications:\n\n${p.code}\n\nIt expires in ${p.expires_in_minutes} minutes. If you did not ask for it, ignore this email.\n`;
  return { subject: "Your webwhen verification code", html, text };
}

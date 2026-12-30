// Whether a user gets watch emails: the signed-in setting, and the unsubscribe
// link in the emails themselves. New with the Worker; the Python API has neither.
import { page } from "../deliver/email";
import { UNSUBSCRIBE_PATH, verifyUnsubscribe } from "../deliver/unsubscribe";
import { d1Time } from "../watch/time";
import { type ApiCtx, caller, validated } from "./ctx";
import { HttpError, type Route } from "./http";
import { bool, model } from "./validate";

const PREFERENCES = "/api/v1/notifications/email-preferences";

async function setWatchEmails(c: ApiCtx, userId: string, on: boolean): Promise<boolean> {
  // A repeated opt-out keeps the first time. False: no such user.
  const r = await c.db
    .prepare("UPDATE users SET email_opted_out_at = CASE WHEN ?2 IS NULL THEN NULL ELSE COALESCE(email_opted_out_at, ?2) END WHERE id = ?1")
    .bind(userId, on ? null : d1Time(c.now()))
    .run();
  return r.meta.changes > 0;
}

async function read(c: ApiCtx): Promise<unknown> {
  const at = await c.db.prepare("SELECT email_opted_out_at FROM users WHERE id = ?").bind(caller(c).id).first<string>("email_opted_out_at");
  return { watch_emails: at === null };
}

async function update(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { body } = await validated(c, params, { body: model({ watch_emails: { check: bool } }) });
  if (!(await setWatchEmails(c, caller(c).id, body.watch_emails as boolean))) throw new HttpError(404, "User not found");
  return { watch_emails: body.watch_emails };
}

const html = (status: number, title: string, body: string) =>
  new Response(page("Watch emails", title, body), {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
  });

// The user a valid link names, else null.
async function linkUser(c: ApiCtx): Promise<string | null> {
  const q = new URL(c.req.url).searchParams;
  const userId = q.get("u") ?? "";
  return (await verifyUnsubscribe(c.unsubscribeSecret, userId, q.get("t") ?? "")) ? userId : null;
}

const invalid = () => html(400, "This link isn't valid", "<p>It may have been cut short. You can turn watch emails off in your notification settings, linked below.</p>");

// GET only asks: mail scanners open links, and must not unsubscribe anyone.
async function confirm(c: ApiCtx): Promise<Response> {
  if (!(await linkUser(c))) return invalid();
  return html(
    200,
    "Stop watch emails?",
    `<p>webwhen keeps watching, but won't email you what it finds. Webhooks keep working.</p><form method="post"><button type="submit" style="padding:10px 16px;background:#0B0B0C;color:#FFFFFF;border:0;border-radius:6px;font:inherit;font-size:14px;cursor:pointer">Unsubscribe</button></form>`,
  );
}

// The page's button, and a mail client's one-click unsubscribe (RFC 8058).
async function unsubscribe(c: ApiCtx): Promise<Response> {
  const userId = await linkUser(c);
  if (!userId) return invalid();
  await setWatchEmails(c, userId, false);
  return html(200, "You're unsubscribed", "<p>webwhen won't email you about your watches. You can turn this back on in your notification settings, linked below.</p>");
}

export const preferenceRoutes: Route<ApiCtx>[] = [
  { method: "GET", path: PREFERENCES, auth: "user", status: 200, raises: [], handle: read },
  { method: "PUT", path: PREFERENCES, auth: "user", status: 200, raises: [404], handle: update },
  { method: "GET", path: UNSUBSCRIBE_PATH, auth: "none", status: 200, raises: [400], responseClass: "HTMLResponse", handle: confirm },
  { method: "POST", path: UNSUBSCRIBE_PATH, auth: "none", status: 200, raises: [400], responseClass: "HTMLResponse", handle: unsubscribe },
];

// /api/v1/email-verification and /api/v1/notifications/sends:
// api/routers/email_verification.py, notifications.py and
// notifications/email.py's EmailVerificationService, over D1.
import { d1Time } from "../watch/time";
import { type ApiCtx, caller, validated } from "./ctx";
import { HttpError, type Route } from "./http";
import { emailStr, int, model, nullable, str } from "./validate";

type Row = Record<string, unknown>;

const V = "/api/v1/email-verification";
const VERIFICATION = "email_verification";
const EXPIRY_MINUTES = 15;
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 60 * 60_000;
const MAX_PER_USER_HOUR = 3;
// Repeat sends to one address are refused once other accounts have sent this
// many to it; an account's first send to an address always passes.
const MAX_PER_RECIPIENT_HOUR = 5;

const RL_5 = { binding: "RL_5", limit: "5 per 1 minute", key: "user_or_ip" } as const;
const RL_10 = { binding: "RL_10", limit: "10 per 1 minute", key: "user_or_ip" } as const;

// secrets.randbelow(10**6), zero-padded: rejection sampling keeps it uniform.
function code(): string {
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < 4_294_000_000) return String(buf[0] % 1_000_000).padStart(6, "0");
  }
}

// hmac.compare_digest over the UTF-8 bytes.
function sameBytes(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// datetime.isoformat() of an aware UTC time: microseconds only when not zero.
export function pyIso(v: unknown): string | null {
  if (typeof v !== "string") return null;
  return v.replace(/\.000000Z$/, "+00:00").replace(/Z$/, "+00:00");
}

const list = (v: unknown): string[] => {
  const a = typeof v === "string" ? JSON.parse(v) : [];
  return Array.isArray(a) ? a.map(String) : [];
};

// The window counts, as can_send_verification computes them.
const COUNTS = `
  SELECT
    COUNT(CASE WHEN user_id = ?1 THEN 1 END) AS by_user,
    COUNT(CASE WHEN user_id = ?1 AND lower(recipient_email) = lower(?2) THEN 1 END) AS by_user_to_recipient,
    COUNT(CASE WHEN user_id <> ?1 AND lower(recipient_email) = lower(?2) THEN 1 END) AS by_others_to_recipient
  FROM notification_sends
  WHERE notification_type = '${VERIFICATION}' AND created_at > ?3 AND (user_id = ?1 OR lower(recipient_email) = lower(?2))`;
const ALLOWED = `(SELECT by_user < ${MAX_PER_USER_HOUR} AND NOT (by_user_to_recipient > 0 AND by_others_to_recipient >= ${MAX_PER_RECIPIENT_HOUR}) FROM (${COUNTS}))`;

async function isVerified(c: ApiCtx, userId: string, email: string): Promise<boolean> {
  const row = await c.db.prepare("SELECT email, verified_notification_emails FROM users WHERE id = ?").bind(userId).first<Row>();
  if (!row) return false;
  return email === row.email || list(row.verified_notification_emails).includes(email);
}

async function send(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { body } = await validated(c, params, { body: model({ email: { check: emailStr } }) });
  const email = body.email as string;
  const user = caller(c);
  if (await isVerified(c, user.id, email)) return { message: "Email already verified" };

  // One batch is one D1 transaction, so the limit check and the writes cannot
  // interleave with another request's (Python takes an advisory lock). Only
  // one pending code per address: a resend replaces it.
  const now = c.now();
  const window = d1Time(now - WINDOW_MS);
  const verificationId = crypto.randomUUID();
  const theCode = code();
  const bind = [user.id, email, window];
  const [, inserted] = await c.db.batch([
    c.db.prepare(`DELETE FROM email_verifications WHERE user_id = ?1 AND email = ?2 AND verified = 0 AND ${ALLOWED}`).bind(...bind),
    c.db
      .prepare(`INSERT INTO email_verifications (id, user_id, email, verification_code, expires_at) SELECT ?4, ?1, ?2, ?5, ?6 WHERE ${ALLOWED}`)
      .bind(...bind, verificationId, theCode, d1Time(now + EXPIRY_MINUTES * 60_000)),
    c.db
      .prepare(`INSERT INTO notification_sends (user_id, recipient_email, notification_type, created_at) SELECT ?1, ?2, '${VERIFICATION}', ?4 WHERE EXISTS (SELECT 1 FROM email_verifications WHERE id = ?5)`)
      .bind(user.id, email, window, d1Time(now), verificationId),
  ]);
  if (inserted.meta.changes === 0) {
    const n = await c.db.prepare(COUNTS).bind(...bind).first<Row>();
    throw new HttpError(
      429,
      Number(n?.by_user) >= MAX_PER_USER_HOUR
        ? "Too many verification requests. Please try again later."
        : "Too many verification emails to this address. Please try again later.",
    );
  }

  const row = await c.db.prepare("SELECT first_name FROM users WHERE id = ?").bind(user.id).first<Row>();
  const userName = (row?.first_name as string | null) || (user.email ?? "").split("@")[0];
  // Python ignores the outcome of the send, as here.
  await c.sendVerificationEmail({ key: verificationId, email, code: theCode, userName, expiresInMinutes: EXPIRY_MINUTES });
  return {
    message: `Verification code sent to ${email}`,
    expires_in_minutes: EXPIRY_MINUTES,
    expires_at: pyIso(d1Time(c.now() + EXPIRY_MINUTES * 60_000)),
  };
}

async function verify(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { body } = await validated(c, params, { body: model({ email: { check: emailStr }, code: { check: str } }) });
  const email = body.email as string;
  const user = caller(c);
  // Python locks the row (FOR UPDATE); here every write is conditional on the
  // attempts count it read, and a lost race reads again.
  for (;;) {
    const r = await c.db
      .prepare("SELECT * FROM email_verifications WHERE user_id = ? AND email = ? AND verified = 0 ORDER BY created_at DESC NULLS FIRST LIMIT 1")
      .bind(user.id, email)
      .first<Row>();
    if (!r) throw new HttpError(400, "No verification pending for this email");
    if (d1Time(c.now()) > (r.expires_at as string)) throw new HttpError(400, "Verification code expired. Request a new one.");
    const attempts = Number(r.attempts ?? 0);
    if (attempts >= MAX_ATTEMPTS) throw new HttpError(400, "Too many failed attempts. Request a new code.");
    if (!sameBytes(r.verification_code as string, body.code as string)) {
      // COALESCE: a NULL count must still count up (Python would fail closed on it).
      const u = await c.db.prepare("UPDATE email_verifications SET attempts = COALESCE(attempts, 0) + 1 WHERE id = ? AND attempts IS ?").bind(r.id, r.attempts).run();
      if (u.meta.changes === 0) continue;
      throw new HttpError(400, `Invalid code. ${MAX_ATTEMPTS - attempts - 1} attempts remaining.`);
    }
    const verifiedAt = d1Time(c.now());
    const [marked] = await c.db.batch([
      c.db.prepare("UPDATE email_verifications SET verified = 1, verified_at = ? WHERE id = ? AND verified = 0 AND attempts IS ?").bind(verifiedAt, r.id, r.attempts),
      c.db
        .prepare(
          `UPDATE users SET verified_notification_emails = json_insert(COALESCE(verified_notification_emails, '[]'), '$[#]', ?1)
           WHERE id = ?2 AND EXISTS (SELECT 1 FROM email_verifications WHERE id = ?3 AND verified = 1 AND verified_at = ?4)
             AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(verified_notification_emails, '[]')) WHERE value = ?1)`,
        )
        .bind(email, user.id, r.id, verifiedAt),
    ]);
    if (marked.meta.changes === 0) continue;
    return { message: "Email verified successfully" };
  }
}

async function listVerified(c: ApiCtx): Promise<unknown> {
  const row = await c.db.prepare("SELECT email, verified_notification_emails FROM users WHERE id = ?").bind(caller(c).id).first<Row>();
  if (!row) throw new Error("user row not found"); // Python subscripts None: 500
  // Python builds list(set(...)), whose order is arbitrary; this keeps the
  // primary email first and drops repeats.
  return { verified_emails: [...new Set([row.email as string, ...list(row.verified_notification_emails)])], primary_email: row.email };
}

async function removeVerified(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { path } = await validated(c, params, { path: { email: str } });
  const user = caller(c);
  const clerkEmail = await c.db.prepare("SELECT email FROM users WHERE id = ?").bind(user.id).first<string>("email");
  if (path.email === clerkEmail) throw new HttpError(400, "Cannot remove primary Clerk email");
  // array_remove: every occurrence; a NULL list stays NULL.
  await c.db
    .prepare(
      `UPDATE users SET verified_notification_emails = (SELECT json_group_array(value) FROM json_each(verified_notification_emails) WHERE value <> ?1)
       WHERE id = ?2 AND verified_notification_emails IS NOT NULL`,
    )
    .bind(path.email, user.id)
    .run();
  return { message: "Email removed from verified list" };
}

// uuid.UUID(s): drop urn:/uuid: and braces and every hyphen, require 32
// characters, then int(hex, 16), which also takes surrounding whitespace, a
// leading +, a 0x prefix and single underscores between digits. Anything else
// raises ValueError, a 500 from this route.
export function pyUuid(s: string): string {
  const hex = s.replace(/urn:/g, "").replace(/uuid:/g, "").replace(/^[{}]+|[{}]+$/g, "").replace(/-/g, "");
  const m = /^\s*\+?(?:0[xX]_?)?([0-9a-fA-F]+(?:_[0-9a-fA-F]+)*)\s*$/.exec(hex);
  if (hex.length !== 32 || !m) throw new Error(`badly formed hexadecimal UUID string: ${s}`);
  const h = BigInt(`0x${m[1].replace(/_/g, "")}`).toString(16).padStart(32, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function sends(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { query } = await validated(c, params, {
    query: {
      notification_type: { check: nullable(str), default: () => null },
      task_id: { check: nullable(str), default: () => null },
      // limit: int = 50, offset: int = 0, unbounded.
      limit: { check: int(), default: () => 50 },
      offset: { check: int(), default: () => 0 },
    },
  });
  const where = ["t.user_id = ?"];
  const binds: unknown[] = [caller(c).id];
  if (query.notification_type) {
    where.push("ns.notification_type = ?");
    binds.push(query.notification_type);
  }
  if (query.task_id) {
    where.push("ns.task_id = ?");
    binds.push(pyUuid(query.task_id as string));
  }
  const limit = query.limit as number;
  const offset = query.offset as number;
  // Postgres refuses a negative LIMIT or OFFSET: a 500.
  if (limit < 0 || offset < 0) throw new Error(`negative ${limit < 0 ? "LIMIT" : "OFFSET"}`);
  const from = `FROM notification_sends ns JOIN tasks t ON ns.task_id = t.id WHERE ${where.join(" AND ")}`;
  const total = await c.db.prepare(`SELECT COUNT(*) AS n ${from}`).bind(...binds).first<number>("n");
  const { results } = await c.db
    .prepare(
      `SELECT ns.id, ns.user_id, ns.task_id, ns.execution_id, ns.recipient_email AS recipient, ns.notification_type, ns.status, ns.error_message, ns.created_at
       ${from} ORDER BY ns.created_at DESC NULLS FIRST LIMIT ? OFFSET ?`,
    )
    .bind(...binds, limit, offset)
    .all<Row>();
  return { sends: results.map((r) => ({ ...r, created_at: pyIso(r.created_at) })), total };
}

export const verificationRoutes: Route<ApiCtx>[] = [
  { method: "POST", path: `${V}/send`, auth: "user", rateLimit: RL_5, status: 200, raises: [429], handle: send },
  { method: "POST", path: `${V}/verify`, auth: "user", rateLimit: RL_10, status: 200, raises: [400], handle: verify },
  { method: "GET", path: `${V}/verified-emails`, auth: "user", status: 200, raises: [], handle: (c) => listVerified(c) },
  { method: "DELETE", path: `${V}/verified-emails/{email}`, auth: "user", status: 200, raises: [400], handle: removeVerified },
];

export const notificationRoutes: Route<ApiCtx>[] = [{ method: "GET", path: "/api/v1/notifications/sends", auth: "user", status: 200, raises: [], handle: sends }];

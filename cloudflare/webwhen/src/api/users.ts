// /auth: api/routers/auth.py over D1. Users, API keys and the welcome flag.
import bcrypt from "bcryptjs";

import { d1Time } from "../watch/time";
import { type ApiCtx, caller, type ClerkProfile, tokenUrlsafe, validated } from "./ctx";
import { apiTime } from "./format";
import { HttpError, type Route } from "./http";
import { model, str, uuid } from "./validate";

type Row = Record<string, unknown>;

const SYNC_FIRST = "User not found. Please sync user first.";
const ACTIVE_KEY = "You already have an active API key. Please revoke it before creating a new one.";
const bit = (v: unknown) => v === 1 || v === true;

// UserRead, in its field order.
function userOut(r: Row): Row {
  return {
    id: r.id,
    clerk_user_id: r.clerk_user_id,
    email: r.email,
    first_name: r.first_name ?? null,
    username: r.username ?? null,
    is_active: bit(r.is_active),
    has_seen_welcome: bit(r.has_seen_welcome),
    created_at: apiTime(r.created_at),
  };
}

// APIKey, in its field order.
function keyOut(r: Row): Row {
  return {
    id: r.id,
    user_id: r.user_id,
    key_prefix: r.key_prefix,
    name: r.name,
    created_at: apiTime(r.created_at),
    last_used_at: apiTime(r.last_used_at),
    is_active: bit(r.is_active),
  };
}

const byClerkId = (c: ApiCtx) => c.db.prepare("SELECT * FROM users WHERE clerk_user_id = ?").bind(caller(c).clerkUserId).first<Row>();

// The caller's Clerk data as Python's auth dependency reads it on a Clerk
// session: its errors are the dependency's. An API key's email is the row's,
// and its first name is read best effort, as sync_user reads it.
async function syncProfile(c: ApiCtx): Promise<{ email: string; firstName: string | null }> {
  const u = caller(c);
  if (u.via === "api_key") {
    let firstName: string | null = null;
    try {
      firstName = (await c.clerkProfile(u.clerkUserId)).firstName;
    } catch {
      // sync_user ignores a failed lookup.
    }
    return { email: u.email!, firstName };
  }
  let p: ClerkProfile;
  try {
    p = await c.clerkProfile(u.clerkUserId);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(500, `Failed to fetch user data: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!p.email) throw new HttpError(400, "User has no email address");
  return { email: p.email, firstName: p.firstName };
}

async function syncUser(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  await validated(c, params, {});
  const { email, firstName } = await syncProfile(c);
  const existing = await byClerkId(c);
  const now = d1Time(c.now());
  if (existing) {
    const needsUpdate = existing.email !== email || (firstName && existing.first_name !== firstName);
    if (!needsUpdate) return { user: userOut(existing), created: false };
    // As the Postgres UPDATE: drop the old address from the verified list,
    // then add the new one unless the list (as it was) already had it.
    const verified = parseList(existing.verified_notification_emails);
    const next = [...verified.filter((e) => e !== existing.email), ...(verified.includes(email) ? [] : [email])];
    const row = await c.db
      .prepare("UPDATE users SET email = ?, first_name = ?, updated_at = ?, verified_notification_emails = ? WHERE id = ? RETURNING *")
      .bind(email, firstName, now, JSON.stringify(next), existing.id)
      .first<Row>();
    return { user: userOut(row!), created: false };
  }
  try {
    const row = await c.db
      .prepare(
        `INSERT INTO users (id, clerk_user_id, email, first_name, is_active, verified_notification_emails, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?) RETURNING *`,
      )
      .bind(crypto.randomUUID(), caller(c).clerkUserId, email, firstName, JSON.stringify([email]), now, now)
      .first<Row>();
    return { user: userOut(row!), created: true };
  } catch (e) {
    if (!String(e).includes("UNIQUE constraint failed")) throw e;
    // Created meanwhile by another request. Another user's row holding this
    // email leaves nothing to return: a 500, as in Python.
    const row = await byClerkId(c);
    if (!row) throw e;
    return { user: userOut(row), created: false };
  }
}

function parseList(v: unknown): string[] {
  try {
    const list = typeof v === "string" ? (JSON.parse(v) as unknown) : null;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const CreateKey = model({ name: { check: str } });

async function createKey(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { body } = await validated(c, params, { body: CreateKey });
  const u = await c.db
    .prepare(
      `SELECT u.id, (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = u.id AND k.is_active = 1) AS active
       FROM users u WHERE u.clerk_user_id = ?`,
    )
    .bind(caller(c).clerkUserId)
    .first<{ id: string; active: number }>();
  if (!u) throw new HttpError(404, SYNC_FIRST);
  if (u.active > 0) throw new HttpError(400, ACTIVE_KEY);
  const key = `sk_${tokenUrlsafe(32)}`;
  const hash = await bcrypt.hash(key, 12);
  // Guarded: a concurrent create (another token of the same user) that got
  // its key in first leaves this one refused, not a second active key.
  const row = await c.db
    .prepare(
      `INSERT INTO api_keys (id, user_id, key_prefix, key_hash, name, created_at, is_active)
       SELECT ?, ?, ?, ?, ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM api_keys WHERE user_id = ? AND is_active = 1) RETURNING *`,
    )
    .bind(crypto.randomUUID(), u.id, `${key.slice(0, 15)}...`, hash, (body as { name: string }).name, d1Time(c.now()), u.id)
    .first<Row>();
  if (!row) throw new HttpError(400, ACTIVE_KEY);
  return { key, key_info: keyOut(row) };
}

async function listKeys(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  await validated(c, params, {});
  const u = await byClerkId(c);
  if (!u) return [];
  const { results } = await c.db.prepare("SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC").bind(u.id).all<Row>();
  return results.map(keyOut);
}

async function revokeKey(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { path } = await validated(c, params, { path: { key_id: uuid } });
  const u = await byClerkId(c);
  if (!u) throw new HttpError(404, "User not found");
  // Python's query also sets updated_at, a column api_keys does not have, so
  // every revoke there is a 500 (#470). This one revokes.
  const row = await c.db.prepare("UPDATE api_keys SET is_active = 0 WHERE id = ? AND user_id = ? RETURNING id").bind(path.key_id, u.id).first();
  if (!row) throw new HttpError(404, "API key not found");
  return { status: "revoked" };
}

async function me(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  await validated(c, params, {});
  const u = await byClerkId(c);
  if (!u) throw new HttpError(404, SYNC_FIRST);
  return userOut(u);
}

async function markWelcomeSeen(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  await validated(c, params, {});
  const row = await c.db.prepare("UPDATE users SET has_seen_welcome = 1 WHERE clerk_user_id = ? RETURNING id").bind(caller(c).clerkUserId).first();
  if (!row) throw new HttpError(404, SYNC_FIRST);
  return { status: "success" };
}

const A = "/auth";
const KEY_RATE = { binding: "RL_3", limit: "3 per 1 minute", key: "user_or_ip" } as const;

// In auth.py's order.
export const userRoutes: Route<ApiCtx>[] = [
  { method: "POST", path: `${A}/sync-user`, auth: "user", status: 200, raises: [], handle: syncUser },
  { method: "POST", path: `${A}/api-keys`, auth: "user", rateLimit: KEY_RATE, status: 200, raises: [400, 404], handle: createKey },
  { method: "GET", path: `${A}/api-keys`, auth: "user", status: 200, raises: [], handle: listKeys },
  { method: "DELETE", path: `${A}/api-keys/{key_id}`, auth: "user", status: 200, raises: [404], handle: revokeKey },
  { method: "GET", path: `${A}/me`, auth: "user", status: 200, raises: [404], handle: me },
  { method: "POST", path: `${A}/mark-welcome-seen`, auth: "user", status: 200, raises: [404], handle: markWelcomeSeen },
];

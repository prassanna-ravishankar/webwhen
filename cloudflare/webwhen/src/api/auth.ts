// Who is calling, as access/auth_provider.py's ProductionAuthProvider decides:
// a bearer token that starts with sk_ is an API key (bcrypt, looked up by its
// prefix); anything else is a Clerk session token.
//
// One deliberate change (plan, inventory row 35): the user's email comes from
// D1, not from a Clerk users.get on every request. Clerk is only read where a
// route needs Clerk's own data (user sync, roles). The token is verified against
// the instance JWKS, which @clerk/backend fetches with the secret key, caches
// per isolate for five minutes and refetches on an unknown kid. So any key Clerk
// signs with is accepted by its kid, including across a rotation; a kid the
// JWKS doesn't hold is a 401.
import { verifyToken } from "@clerk/backend";
import bcrypt from "bcryptjs";

import { d1Time } from "../watch/time";
import { HttpError } from "./http";

export interface User {
  // users.id, or the uuid5 Python derives when the user has no row yet.
  id: string;
  clerkUserId: string;
  // Null until the user's row exists (sync-user creates it).
  email: string | null;
  // A Clerk session, or an API key (whose email is the row's).
  via: "clerk" | "api_key";
}

export interface AuthEnv {
  DB: D1Database;
  CLERK_SECRET_KEY?: string;
}

// clerk_backend_api's TokenVerificationErrorReason texts, by the reason codes
// both SDKs share. The 401 detail is "Token verification failed: <text>".
const PY_TOKEN_INVALID = "Token is invalid and could not be verified.";
const PY_REASON_TEXT: Record<string, string> = {
  "token-expired": "Token has expired and is no longer valid.",
  "token-invalid": PY_TOKEN_INVALID,
  "token-invalid-authorized-parties": "Authorized party claim (azp) does not match any of the authorized parties.",
  "token-iat-in-the-future": "Token Issued At claim (iat) represents a time in the future.",
  "token-not-active-yet": "Token is not yet valid. Not Before claim (nbf) is in the future.",
  "token-invalid-signature": "Token signature is invalid and could not be verified.",
  "jwk-failed-to-resolve": "Failed to resolve JWK. Public Key is not in the proper format.",
  "jwk-local-missing": "Failed to resolve JWK. Public Key is not in the proper format.",
  "jwk-remote-failed-to-load": "Failed to load JWKS from Clerk Backend API. Contact support@clerk.com.",
  "jwk-remote-invalid": "The JWKS endpoint did not contain any signing keys. Contact support@clerk.com.",
  "jwk-remote-missing": "Unable to find a signing key in JWKS that matches the kid of the provided session token.",
  "jwk-kid-mismatch": "Unable to find a signing key in JWKS that matches the kid of the provided session token.",
};

const unauthorized = (detail: string) => new HttpError(401, detail);

// HTTPBearer(auto_error=False): a missing header, another scheme, or an empty
// credential are all "no credentials".
export function bearer(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const space = header.indexOf(" ");
  const [scheme, credentials] = space < 0 ? [header, ""] : [header.slice(0, space), header.slice(space + 1)];
  return scheme.toLowerCase() === "bearer" && credentials ? credentials : null;
}

export async function authenticate(req: Request, env: AuthEnv, nowMs: () => number = Date.now): Promise<User> {
  const token = bearer(req);
  if (token === null) throw unauthorized("Not authenticated");
  return token.startsWith("sk_") ? apiKeyUser(token, env, nowMs) : clerkUser(token, env);
}

async function clerkUser(token: string, env: AuthEnv): Promise<User> {
  if (!env.CLERK_SECRET_KEY) throw new HttpError(503, "Clerk authentication not configured");
  let sub: unknown;
  try {
    const payload = await verifyToken(token, { secretKey: env.CLERK_SECRET_KEY });
    sub = payload.sub;
  } catch (e) {
    const reason = (e as { reason?: unknown }).reason;
    if (typeof reason === "string") throw unauthorized(`Token verification failed: ${PY_REASON_TEXT[reason] ?? PY_TOKEN_INVALID}`);
    console.error(JSON.stringify({ event: "api_clerk_verify_error", error: String(e).slice(0, 300) }));
    throw unauthorized("Could not validate credentials");
  }
  if (typeof sub !== "string" || !sub) throw unauthorized("Invalid authentication token");
  const row = await env.DB.prepare("SELECT id, email FROM users WHERE clerk_user_id = ?").bind(sub).first<{ id: string; email: string }>();
  return { id: row?.id ?? (await uuid5Dns(`auth:${sub}`)), clerkUserId: sub, email: row?.email ?? null, via: "clerk" };
}

async function apiKeyUser(key: string, env: AuthEnv, nowMs: () => number): Promise<User> {
  const row = await env.DB.prepare(
    `SELECT k.id AS key_id, k.user_id, k.key_hash, u.clerk_user_id, u.email
     FROM api_keys k JOIN users u ON k.user_id = u.id
     WHERE k.key_prefix = ? AND k.is_active = 1 LIMIT 1`,
  )
    .bind(`${key.slice(0, 15)}...`)
    .first<{ key_id: string; user_id: string; key_hash: string; clerk_user_id: string; email: string }>();
  if (!row || !(await bcrypt.compare(key, row.key_hash))) throw unauthorized("Invalid API key");
  await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(d1Time(nowMs()), row.key_id).run();
  return { id: row.user_id, clerkUserId: row.clerk_user_id, email: row.email, via: "api_key" };
}

// uuid.uuid5(uuid.NAMESPACE_DNS, name).
const NAMESPACE_DNS = "6ba7b8109dad11d180b400c04fd430c8";
export async function uuid5Dns(name: string): Promise<string> {
  const ns = Uint8Array.from(NAMESPACE_DNS.match(/../g)!.map((h) => parseInt(h, 16)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", new Uint8Array([...ns, ...new TextEncoder().encode(name)])));
  const b = digest.slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

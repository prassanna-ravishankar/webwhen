// Shared by the API tests: Clerk-shaped session tokens signed with a key
// made for the run, a request helper, and synthetic users.
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { vi } from "vitest";

import { type ApiDeps, type ApiEnv, handleApi } from "../src/api/app";
import type { Env } from "./entry";

export const E = env as unknown as Env;
export const ORIGIN = "https://webwhen.ai";
let n = 0;
export const seq = () => n;
export const id = (p: string) => `${p}000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

// A Clerk-shaped RS256 session token signed with a key made for the run.
// @clerk/backend 3 accepts only the session-token category in the header.
// The API verifies against the instance JWKS, which @clerk/backend fetches
// from the Backend API with the secret key; setupApi stubs that one URL.
export const RUN_KID = "ins_test";
export const JWKS_URL = "https://api.clerk.com/v1/jwks";
let signer: CryptoKey;
let jwks: JsonWebKey[] = [];
let jwksFetches = 0;
export const jwksFetchCount = () => jwksFetches;
// Publish another signing key in the instance JWKS, as a rotation would.
export async function addJwk(publicKey: CryptoKey, kid: string): Promise<void> {
  jwks.push({ ...((await crypto.subtle.exportKey("jwk", publicKey)) as JsonWebKey), kid, alg: "RS256", use: "sig" } as JsonWebKey);
}
const b64url = (b: ArrayBuffer | Uint8Array | string) =>
  btoa(typeof b === "string" ? b : String.fromCharCode(...new Uint8Array(b as ArrayBuffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export async function token(
  sub: string,
  claims: Record<string, unknown> = {},
  key: CryptoKey = signer,
  header: Record<string, unknown> = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: RUN_KID, cat: "cl_B7d4PD111AAA", ...header }));
  const body = b64url(JSON.stringify({ sub, iat: now - 5, nbf: now - 5, exp: now + 60, iss: "https://clerk.example.test", ...claims }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}
export const rsa = () =>
  crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, [
    "sign",
    "verify",
  ]) as Promise<CryptoKeyPair>;

export const apiEnv = (extra: Partial<ApiEnv> = {}) => ({ ...E, CLERK_SECRET_KEY: "sk_test_run", ...extra }) as unknown as ApiEnv;

export async function call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: string | Uint8Array; headers?: Record<string, string>; env?: ApiEnv; deps?: ApiDeps; origin?: string } = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | Uint8Array | undefined = opts.raw;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] ??= "application/json";
  }
  const ctx = createExecutionContext();
  const res = await handleApi(new Request(`${opts.origin ?? "https://api.webwhen.ai"}${path}`, { method, headers, body }), opts.env ?? apiEnv(), ctx, opts.deps);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json: json as any, text };
}

export async function newUser() {
  const userId = id("a1");
  const clerk = `user_${userId.slice(0, 8)}${n}`;
  await E.DB.prepare("INSERT INTO users (id, clerk_user_id, email) VALUES (?, ?, ?)").bind(userId, clerk, `${clerk}@example.test`).run();
  return { userId, clerk, token: await token(clerk) };
}

export const watchOf = (taskId: string) => getAgentByName(E.WATCH, taskId);

// Call from beforeAll: the D1 schema, the run's signing key and the JWKS stub.
export async function setupApi(): Promise<void> {
  await applyD1Migrations(E.DB, E.TEST_MIGRATIONS);
  const pair = await rsa();
  signer = pair.privateKey;
  jwks = [];
  await addJwk(pair.publicKey, RUN_KID);
  // @clerk/backend binds fetch at import unless NODE_ENV is "test" (its
  // runtime.fetch reads it per call), and the workers pool leaves it unset.
  process.env.NODE_ENV = "test";
  if (vi.isMockFunction(globalThis.fetch)) return; // stubbed by an earlier call
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== JWKS_URL) {
      if (url.startsWith("https://api.clerk.com/")) throw new Error(`test reached the real Clerk API: ${url}`);
      return realFetch(input, init);
    }
    jwksFetches++;
    return Promise.resolve(Response.json({ keys: jwks }));
  });
}

// /auth: users, API keys and the welcome flag, against api/routers/auth.py.
// Synthetic data only.
import bcrypt from "bcryptjs";
import { beforeAll, describe, expect, it } from "vitest";

import type { ApiDeps } from "../src/api/app";
import type { ClerkProfile } from "../src/api/ctx";
import { apiEnv, call, E, newUser, setupApi, token } from "./api-helpers";

beforeAll(setupApi);

let k = 0;
const fresh = () => `user_auth_${Date.now().toString(36)}_${++k}`;
const profile = (p: Partial<ClerkProfile> | Error): ApiDeps => ({
  clerkProfile: async () => {
    if (p instanceof Error) throw p;
    return { email: null, firstName: null, ...p };
  },
});
const verified = async (clerk: string) =>
  JSON.parse((await E.DB.prepare("SELECT verified_notification_emails AS v FROM users WHERE clerk_user_id = ?").bind(clerk).first<string>("v"))!);

describe("/auth/me and mark-welcome-seen", () => {
  it("returns UserRead for a synced user; others are told to sync first", async () => {
    expect(await call("GET", "/auth/me", { token: await token(fresh()) })).toMatchObject({
      status: 404,
      json: { detail: "User not found. Please sync user first." },
    });
    const u = await newUser();
    const me = await call("GET", "/auth/me", { token: u.token });
    expect(Object.keys(me.json)).toEqual(["id", "clerk_user_id", "email", "first_name", "username", "is_active", "has_seen_welcome", "created_at"]);
    expect(me.json).toMatchObject({ id: u.userId, clerk_user_id: u.clerk, first_name: null, is_active: true, has_seen_welcome: false });
    expect(me.json.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/);
  });

  it("marks the welcome seen", async () => {
    expect(await call("POST", "/auth/mark-welcome-seen", { token: await token(fresh()) })).toMatchObject({ status: 404 });
    const u = await newUser();
    expect(await call("POST", "/auth/mark-welcome-seen", { token: u.token })).toMatchObject({ status: 200, json: { status: "success" } });
    expect((await call("GET", "/auth/me", { token: u.token })).json.has_seen_welcome).toBe(true);
  });
});

describe("/auth/sync-user", () => {
  it("creates the user from Clerk's primary email, then leaves it alone", async () => {
    const clerk = fresh();
    const t = await token(clerk);
    const first = await call("POST", "/auth/sync-user", { token: t, deps: profile({ email: `${clerk}@example.test`, firstName: "Ada" }) });
    expect(first).toMatchObject({ status: 200, json: { created: true, user: { clerk_user_id: clerk, email: `${clerk}@example.test`, first_name: "Ada", is_active: true } } });
    expect(await verified(clerk)).toEqual([`${clerk}@example.test`]);
    const again = await call("POST", "/auth/sync-user", { token: t, deps: profile({ email: `${clerk}@example.test`, firstName: "Ada" }) });
    expect(again.json).toEqual({ created: false, user: first.json.user });
    // The auth dependency's own user is the row now.
    expect((await call("GET", "/auth/me", { token: t })).json.id).toBe(first.json.user.id);
  });

  it("updates a changed email or name with the Postgres list rule", async () => {
    const clerk = fresh();
    const t = await token(clerk);
    const old = `${clerk}@example.test`;
    await call("POST", "/auth/sync-user", { token: t, deps: profile({ email: old }) });
    await E.DB.prepare("UPDATE users SET verified_notification_emails = ? WHERE clerk_user_id = ?").bind(JSON.stringify([old, "alt@example.test"]), clerk).run();
    // A new email: the old one leaves the list, the new one joins it.
    const moved = await call("POST", "/auth/sync-user", { token: t, deps: profile({ email: `new.${old}` }) });
    expect(moved.json).toMatchObject({ created: false, user: { email: `new.${old}`, first_name: null } });
    expect(await verified(clerk)).toEqual(["alt@example.test", `new.${old}`]);
    // Only the name changes: as Postgres computes it, the email leaves the list.
    expect((await call("POST", "/auth/sync-user", { token: t, deps: profile({ email: `new.${old}`, firstName: "Grace" }) })).json.user.first_name).toBe("Grace");
    expect(await verified(clerk)).toEqual(["alt@example.test"]);
  });

  it("a NULL list takes the new email; an email already listed is not added twice", async () => {
    const clerk = fresh();
    const t = await token(clerk);
    await call("POST", "/auth/sync-user", { token: t, deps: profile({ email: `${clerk}@example.test` }) });
    await E.DB.prepare("UPDATE users SET verified_notification_emails = NULL WHERE clerk_user_id = ?").bind(clerk).run();
    await call("POST", "/auth/sync-user", { token: t, deps: profile({ email: `b.${clerk}@example.test` }) });
    expect(await verified(clerk)).toEqual([`b.${clerk}@example.test`]);
    await E.DB.prepare("UPDATE users SET verified_notification_emails = ? WHERE clerk_user_id = ?").bind(JSON.stringify([`b.${clerk}@example.test`, `c.${clerk}@example.test`]), clerk).run();
    await call("POST", "/auth/sync-user", { token: t, deps: profile({ email: `c.${clerk}@example.test` }) });
    expect(await verified(clerk)).toEqual([`c.${clerk}@example.test`]);
  });

  it("answers Clerk failures as Python's auth dependency does", async () => {
    const t = await token(fresh());
    expect(await call("POST", "/auth/sync-user", { token: t, deps: profile(new Error("clerk down")) })).toMatchObject({
      status: 500,
      json: { detail: "Failed to fetch user data: clerk down" },
    });
    expect(await call("POST", "/auth/sync-user", { token: t, deps: profile({}) })).toMatchObject({ status: 400, json: { detail: "User has no email address" } });
    // No secret key: no token verifies, so sync-user never reaches Clerk.
    expect(await call("POST", "/auth/sync-user", { token: t, env: apiEnv({ CLERK_SECRET_KEY: undefined }) })).toMatchObject({
      status: 503,
      json: { detail: "Clerk authentication not configured" },
    });
  });

  it("an email another user holds is a 500, as the UNIQUE violation is in Python", async () => {
    const other = await newUser();
    const res = await call("POST", "/auth/sync-user", { token: await token(fresh()), deps: profile({ email: `${other.clerk}@example.test` }) });
    expect(res.status).toBe(500);
  });
});

describe("/auth/api-keys", () => {
  it("creates one key, shown once, that authenticates; a second is refused until it is revoked", async () => {
    expect(await call("POST", "/auth/api-keys", { token: await token(fresh()), body: { name: "ci" } })).toMatchObject({
      status: 404,
      json: { detail: "User not found. Please sync user first." },
    });
    const u = await newUser();
    const made = await call("POST", "/auth/api-keys", { token: u.token, body: { name: "ci" } });
    expect(made.status).toBe(200);
    const key = made.json.key as string;
    expect(key).toMatch(/^sk_[A-Za-z0-9_-]{43}$/);
    expect(Object.keys(made.json.key_info)).toEqual(["id", "user_id", "key_prefix", "name", "created_at", "last_used_at", "is_active"]);
    expect(made.json.key_info).toMatchObject({ user_id: u.userId, key_prefix: `${key.slice(0, 15)}...`, name: "ci", last_used_at: null, is_active: true });
    expect(made.json.key_info.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/);
    const hash = await E.DB.prepare("SELECT key_hash FROM api_keys WHERE id = ?").bind(made.json.key_info.id).first<string>("key_hash");
    expect(hash).toMatch(/^\$2b\$12\$/);
    expect(await bcrypt.compare(key, hash!)).toBe(true);

    expect((await call("GET", "/auth/me", { token: key })).json.id).toBe(u.userId);
    expect(await call("POST", "/auth/api-keys", { token: u.token, body: { name: "second" } })).toMatchObject({
      status: 400,
      json: { detail: "You already have an active API key. Please revoke it before creating a new one." },
    });
    const listed = await call("GET", "/auth/api-keys", { token: u.token });
    expect(listed.json).toHaveLength(1);
    expect(listed.json[0].last_used_at).not.toBeNull();

    const other = await newUser();
    expect(await call("DELETE", `/auth/api-keys/${made.json.key_info.id}`, { token: other.token })).toMatchObject({ status: 404, json: { detail: "API key not found" } });
    expect(await call("DELETE", `/auth/api-keys/${made.json.key_info.id}`, { token: await token(fresh()) })).toMatchObject({ status: 404, json: { detail: "User not found" } });
    expect((await call("DELETE", "/auth/api-keys/not-a-uuid", { token: u.token })).status).toBe(422);
    expect(await call("DELETE", `/auth/api-keys/${made.json.key_info.id}`, { token: u.token })).toMatchObject({ status: 200, json: { status: "revoked" } });
    expect(await call("GET", "/auth/me", { token: key })).toMatchObject({ status: 401, json: { detail: "Invalid API key" } });
    expect((await call("GET", "/auth/api-keys", { token: u.token })).json[0].is_active).toBe(false);
    // Revoked, a new key can be made; the list is newest first.
    const second = await call("POST", "/auth/api-keys", { token: u.token, body: { name: "second" } });
    expect(second.status).toBe(200);
    expect((await call("GET", "/auth/api-keys", { token: u.token })).json.map((x: { name: string }) => x.name)).toEqual(["second", "ci"]);
    expect((await call("GET", "/auth/api-keys", { token: await token(fresh()) })).json).toEqual([]);
  });

  it("sync-user through an API key keeps the row's email and reads the name best effort", async () => {
    const u = await newUser();
    const key = (await call("POST", "/auth/api-keys", { token: u.token, body: { name: "sdk" } })).json.key;
    const synced = await call("POST", "/auth/sync-user", { token: key, deps: profile(new Error("clerk down")) });
    expect(synced).toMatchObject({ status: 200, json: { created: false, user: { email: `${u.clerk}@example.test`, first_name: null } } });
  });

  it("a key can revoke itself; it stops working at once", async () => {
    const u = await newUser();
    const made = (await call("POST", "/auth/api-keys", { token: u.token, body: { name: "self" } })).json;
    expect(await call("DELETE", `/auth/api-keys/${made.key_info.id}`, { token: made.key })).toMatchObject({ status: 200, json: { status: "revoked" } });
    expect(await call("GET", "/auth/me", { token: made.key })).toMatchObject({ status: 401, json: { detail: "Invalid API key" } });
  });

  it("refuses a second active key made concurrently through another token", async () => {
    const u = await newUser();
    const key = (await call("POST", "/auth/api-keys", { token: u.token, body: { name: "one" } })).json.key;
    await E.DB.prepare("UPDATE api_keys SET is_active = 0 WHERE key_prefix = ?").bind(`${key.slice(0, 15)}...`).run();
    const [a, b] = await Promise.all([
      call("POST", "/auth/api-keys", { token: u.token, body: { name: "a" } }),
      call("POST", "/auth/api-keys", { token: await token(u.clerk, { sid: "other" }), body: { name: "b" } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ? AND is_active = 1").bind(u.userId).first<number>("n")).toBe(1);
  });

  it("limits creation to 3 a minute, after validation", async () => {
    const u = await newUser();
    for (let i = 0; i < 4; i++) expect((await call("POST", "/auth/api-keys", { token: u.token, body: {} })).status).toBe(422);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await call("POST", "/auth/api-keys", { token: u.token, body: { name: "x" }, env: apiEnv() })).status);
    expect(codes).toEqual([200, 400, 400, 429]);
    expect((await call("POST", "/auth/api-keys", { token: u.token, body: { name: "x" } })).json).toEqual({ error: "Rate limit exceeded: 3 per 1 minute" });
  });
});

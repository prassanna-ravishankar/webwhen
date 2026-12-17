// /api/v1/email-verification and /api/v1/notifications/sends, against the
// behaviour of email_verification.py, notifications.py and
// EmailVerificationService.
import { beforeAll, describe, expect, it } from "vitest";

import type { VerificationEmail } from "../src/api/ctx";
import { pyIso, pyUuid } from "../src/api/verification";
import { apiEnv, call, E, id, newUser, setupApi } from "./api-helpers";

beforeAll(setupApi);

const V = "/api/v1/email-verification";
const NOW = Date.parse("2031-03-04T05:06:07.890Z");

function mailer() {
  const sent: VerificationEmail[] = [];
  return { sent, deps: (now = NOW) => ({ now: () => now, sendVerificationEmail: async (m: VerificationEmail) => void sent.push(m) }) };
}

const pending = (userId: string, email: string) =>
  E.DB.prepare("SELECT * FROM email_verifications WHERE user_id = ? AND email = ? AND verified = 0").bind(userId, email).all();

describe("email verification", () => {
  it("sends a 6-digit code, records the send, and answers as Python", async () => {
    const u = await newUser();
    await E.DB.prepare("UPDATE users SET first_name = 'Ada' WHERE id = ?").bind(u.userId).run();
    const m = mailer();
    const res = await call("POST", `${V}/send`, { token: u.token, body: { email: "New@Example.COM" }, deps: m.deps() });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ message: "Verification code sent to New@example.com", expires_in_minutes: 15, expires_at: "2031-03-04T05:21:07.890000+00:00" });
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0]).toMatchObject({ email: "New@example.com", userName: "Ada", expiresInMinutes: 15 });
    expect(m.sent[0].code).toMatch(/^\d{6}$/);
    const { results } = await pending(u.userId, "New@example.com");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ verification_code: m.sent[0].code, expires_at: "2031-03-04T05:21:07.890000Z", attempts: 0 });
    expect(await E.DB.prepare("SELECT count(*) AS n FROM notification_sends WHERE user_id = ? AND notification_type = 'email_verification'").bind(u.userId).first("n")).toBe(1);
  });

  it("without an injected sender, the code goes through EMAIL, and outside production to ALERT_TO only", async () => {
    const u = await newUser();
    const sent: { to: string; subject: string; text: string }[] = [];
    const env = apiEnv({ EMAIL: { send: async (m) => void sent.push(m) }, ALERT_TO: "ops@example.test" });
    const res = await call("POST", `${V}/send`, { token: u.token, body: { email: "user@example.com" }, env, deps: { now: () => NOW } });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("ops@example.test");
    const { results } = await pending(u.userId, "user@example.com");
    expect(sent[0].text).toContain(String(results[0].verification_code));
  });

  it("names the user by their email's local part without a first name; a resend replaces the pending code", async () => {
    const u = await newUser();
    const m = mailer();
    await call("POST", `${V}/send`, { token: u.token, body: { email: "a@example.com" }, deps: m.deps() });
    await call("POST", `${V}/send`, { token: u.token, body: { email: "a@example.com" }, deps: m.deps() });
    expect(m.sent[0].userName).toBe(u.clerk);
    const { results } = await pending(u.userId, "a@example.com");
    expect(results.map((r) => r.verification_code)).toEqual([m.sent[1].code]);
  });

  it("answers 'already verified' for the account email or a verified one, and sends nothing", async () => {
    const u = await newUser();
    await E.DB.prepare(`UPDATE users SET email = 'me@example.com', verified_notification_emails = '["other@example.com"]' WHERE id = ?`).bind(u.userId).run();
    const m = mailer();
    for (const email of ["me@example.com", "other@example.com"]) {
      expect((await call("POST", `${V}/send`, { token: u.token, body: { email }, deps: m.deps() })).json).toEqual({ message: "Email already verified" });
    }
    expect(m.sent).toHaveLength(0);
  });

  it("limits an account to 3 sends an hour", async () => {
    const u = await newUser();
    const m = mailer();
    for (const n of [1, 2, 3]) expect((await call("POST", `${V}/send`, { token: u.token, body: { email: `x${n}@example.com` }, deps: m.deps() })).status).toBe(200);
    const fourth = await call("POST", `${V}/send`, { token: u.token, body: { email: "x4@example.com" }, deps: m.deps() });
    expect(fourth).toMatchObject({ status: 429, json: { detail: "Too many verification requests. Please try again later." } });
    expect(m.sent).toHaveLength(3);
    // An hour later the window has passed.
    expect((await call("POST", `${V}/send`, { token: u.token, body: { email: "x4@example.com" }, deps: m.deps(NOW + 3_600_001) })).status).toBe(200);
  });

  it("refuses a repeat send to an address others have flooded, never a first send", async () => {
    const target = "Target@example.com";
    for (let i = 0; i < 5; i++) {
      const other = await newUser();
      await E.DB.prepare("INSERT INTO notification_sends (user_id, recipient_email, notification_type, created_at) VALUES (?, ?, 'email_verification', ?)")
        .bind(other.userId, "target@EXAMPLE.com", "2031-03-04T05:00:00.000000Z")
        .run();
    }
    const u = await newUser();
    const m = mailer();
    expect((await call("POST", `${V}/send`, { token: u.token, body: { email: target }, deps: m.deps() })).status).toBe(200);
    expect(await call("POST", `${V}/send`, { token: u.token, body: { email: target }, deps: m.deps() })).toMatchObject({
      status: 429,
      json: { detail: "Too many verification emails to this address. Please try again later." },
    });
  });

  it("counts the caller's own earlier send to the address case-insensitively", async () => {
    const target = "Flooded@example.com";
    for (let i = 0; i < 5; i++) {
      const other = await newUser();
      await E.DB.prepare("INSERT INTO notification_sends (user_id, recipient_email, notification_type, created_at) VALUES (?, ?, 'email_verification', ?)")
        .bind(other.userId, target, "2031-03-04T05:00:00.000000Z")
        .run();
    }
    const u = await newUser();
    await E.DB.prepare("INSERT INTO notification_sends (user_id, recipient_email, notification_type, created_at) VALUES (?, 'FLOODED@EXAMPLE.COM', 'email_verification', ?)")
      .bind(u.userId, "2031-03-04T05:00:00.000000Z")
      .run();
    expect((await call("POST", `${V}/send`, { token: u.token, body: { email: target }, deps: mailer().deps() })).json).toEqual({
      detail: "Too many verification emails to this address. Please try again later.",
    });
  });

  it("holds the limit and one pending code under concurrent sends", async () => {
    const u = await newUser();
    const m = mailer();
    const many = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => call("POST", `${V}/send`, { token: u.token, body: { email: `p${n}@example.com` }, deps: m.deps() })));
    expect(many.map((r) => r.status).sort()).toEqual([200, 200, 200, 429, 429, 429]);
    const v = await newUser();
    await Promise.all([1, 2, 3].map(() => call("POST", `${V}/send`, { token: v.token, body: { email: "same@example.com" }, deps: m.deps() })));
    expect((await pending(v.userId, "same@example.com")).results).toHaveLength(1);
  });

  it("gives exactly 5 guesses and one success under concurrent verifies", async () => {
    const u = await newUser();
    const m = mailer();
    await call("POST", `${V}/send`, { token: u.token, body: { email: "g@example.com" }, deps: m.deps() });
    const wrong = m.sent[0].code === "000000" ? "000001" : "000000";
    const guesses = await Promise.all(Array.from({ length: 9 }, () => call("POST", `${V}/verify`, { token: u.token, body: { email: "g@example.com", code: wrong }, deps: m.deps() })));
    const details = guesses.map((r) => (r.json as { detail: string }).detail);
    expect(details.filter((d) => d.startsWith("Invalid code")).sort()).toEqual([0, 1, 2, 3, 4].map((n) => `Invalid code. ${n} attempts remaining.`));
    expect(details.filter((d) => d.startsWith("Too many failed attempts"))).toHaveLength(4);
    const w = await newUser();
    await call("POST", `${V}/send`, { token: w.token, body: { email: "h@example.com" }, deps: m.deps() });
    const right = await Promise.all([1, 2, 3].map(() => call("POST", `${V}/verify`, { token: w.token, body: { email: "h@example.com", code: m.sent[1].code }, deps: m.deps() })));
    expect(right.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    expect(JSON.parse((await E.DB.prepare("SELECT verified_notification_emails AS v FROM users WHERE id = ?").bind(w.userId).first<string>("v"))!)).toEqual(["h@example.com"]);
  });

  it("counts a NULL attempts value up rather than allowing unlimited guesses", async () => {
    const u = await newUser();
    const m = mailer();
    await call("POST", `${V}/send`, { token: u.token, body: { email: "n@example.com" }, deps: m.deps() });
    await E.DB.prepare("UPDATE email_verifications SET attempts = NULL WHERE user_id = ?").bind(u.userId).run();
    const wrong = m.sent[0].code === "000000" ? "000001" : "000000";
    const texts: string[] = [];
    for (let i = 0; i < 6; i++) texts.push(((await call("POST", `${V}/verify`, { token: u.token, body: { email: "n@example.com", code: wrong }, deps: m.deps() })).json as { detail: string }).detail);
    expect(texts.at(-1)).toBe("Too many failed attempts. Request a new code.");
  });

  it("verifies the right code once, adding the address to the verified list", async () => {
    const u = await newUser();
    const m = mailer();
    await call("POST", `${V}/send`, { token: u.token, body: { email: "v@example.com" }, deps: m.deps() });
    const ok = await call("POST", `${V}/verify`, { token: u.token, body: { email: "v@example.com", code: m.sent[0].code }, deps: m.deps() });
    expect(ok).toMatchObject({ status: 200, json: { message: "Email verified successfully" } });
    expect(JSON.parse((await E.DB.prepare("SELECT verified_notification_emails AS v FROM users WHERE id = ?").bind(u.userId).first<string>("v"))!)).toEqual(["v@example.com"]);
    expect(await call("POST", `${V}/verify`, { token: u.token, body: { email: "v@example.com", code: m.sent[0].code }, deps: m.deps() })).toMatchObject({
      status: 400,
      json: { detail: "No verification pending for this email" },
    });
    // A second verification of the same address does not list it twice.
    await E.DB.prepare("DELETE FROM notification_sends WHERE user_id = ?").bind(u.userId).run();
    await E.DB.prepare("UPDATE users SET verified_notification_emails = '[]' WHERE id = ?").bind(u.userId).run();
    await call("POST", `${V}/send`, { token: u.token, body: { email: "v@example.com" }, deps: m.deps() });
    await E.DB.prepare(`UPDATE users SET verified_notification_emails = '["v@example.com"]' WHERE id = ?`).bind(u.userId).run();
    await call("POST", `${V}/verify`, { token: u.token, body: { email: "v@example.com", code: m.sent[1].code }, deps: m.deps() });
    expect(JSON.parse((await E.DB.prepare("SELECT verified_notification_emails AS v FROM users WHERE id = ?").bind(u.userId).first<string>("v"))!)).toEqual(["v@example.com"]);
  });

  it("counts wrong codes down to 'too many attempts'; refuses an expired code", async () => {
    const u = await newUser();
    const m = mailer();
    await call("POST", `${V}/send`, { token: u.token, body: { email: "w@example.com" }, deps: m.deps() });
    const wrong = m.sent[0].code === "000000" ? "000001" : "000000";
    for (const left of [4, 3, 2, 1, 0]) {
      expect((await call("POST", `${V}/verify`, { token: u.token, body: { email: "w@example.com", code: wrong }, deps: m.deps() })).json).toEqual({ detail: `Invalid code. ${left} attempts remaining.` });
    }
    expect((await call("POST", `${V}/verify`, { token: u.token, body: { email: "w@example.com", code: m.sent[0].code }, deps: m.deps() })).json).toEqual({
      detail: "Too many failed attempts. Request a new code.",
    });
    await call("POST", `${V}/send`, { token: u.token, body: { email: "e@example.com" }, deps: m.deps() });
    const late = await call("POST", `${V}/verify`, { token: u.token, body: { email: "e@example.com", code: m.sent[1].code }, deps: m.deps(NOW + 15 * 60_000 + 1) });
    expect(late).toMatchObject({ status: 400, json: { detail: "Verification code expired. Request a new one." } });
  });

  it("validates bodies as Pydantic: EmailStr and a required code", async () => {
    const u = await newUser();
    const res = await call("POST", `${V}/verify`, { token: u.token, body: { email: "nope" } });
    expect(res.status).toBe(422);
    expect((res.json as { detail: { loc: string[]; type: string }[] }).detail.map((d) => [d.loc.join("."), d.type])).toEqual([
      ["body.email", "value_error"],
      ["body.code", "missing"],
    ]);
  });

  it("lists verified emails with the account email first; removes any but the account email", async () => {
    const u = await newUser();
    await E.DB.prepare(`UPDATE users SET email = 'me2@example.com', verified_notification_emails = '["b@example.com", "me2@example.com", "b@example.com", "c@example.com"]' WHERE id = ?`)
      .bind(u.userId)
      .run();
    expect((await call("GET", `${V}/verified-emails`, { token: u.token })).json).toEqual({
      verified_emails: ["me2@example.com", "b@example.com", "c@example.com"],
      primary_email: "me2@example.com",
    });
    expect(await call("DELETE", `${V}/verified-emails/me2@example.com`, { token: u.token })).toMatchObject({ status: 400, json: { detail: "Cannot remove primary Clerk email" } });
    expect((await call("DELETE", `${V}/verified-emails/b%40example.com`, { token: u.token })).json).toEqual({ message: "Email removed from verified list" });
    expect(JSON.parse((await E.DB.prepare("SELECT verified_notification_emails AS v FROM users WHERE id = ?").bind(u.userId).first<string>("v"))!)).toEqual([
      "me2@example.com",
      "c@example.com",
    ]);
  });
});

describe("notification sends", () => {
  it("lists the caller's sends on their own tasks, newest first, with filters and a total", async () => {
    const u = await newUser();
    const other = await newUser();
    const [t1, t2, t3] = [id("b1"), id("b1"), id("b1")];
    for (const [t, owner] of [[t1, u.userId], [t2, u.userId], [t3, other.userId]]) {
      await E.DB.prepare("INSERT INTO tasks (id, user_id, name, search_query, condition_description) VALUES (?, ?, ?, 'q', 'c')").bind(t, owner, t).run();
    }
    const send = (sid: string, task: string | null, type: string, at: string | null) =>
      E.DB.prepare("INSERT INTO notification_sends (id, user_id, task_id, recipient_email, notification_type, created_at, status, error_message) VALUES (?, ?, ?, 'r@example.com', ?, ?, 'failed', 'boom')")
        .bind(sid, u.userId, task, type, at)
        .run();
    const s = [id("c1"), id("c1"), id("c1"), id("c1"), id("c1")];
    await send(s[0], t1, "email", "2031-01-01T00:00:00.000000Z");
    await send(s[1], t2, "webhook", "2031-01-02T00:00:00.123456Z");
    await send(s[2], t1, "email", null);
    await send(s[3], null, "email_verification", "2031-01-03T00:00:00.000000Z");
    await send(s[4], t3, "email", "2031-01-04T00:00:00.000000Z");
    const all = await call("GET", "/api/v1/notifications/sends", { token: u.token });
    expect(all.json).toMatchObject({ total: 3 });
    const sends = (all.json as { sends: Record<string, unknown>[] }).sends;
    expect(sends.map((r) => r.id)).toEqual([s[2], s[1], s[0]]);
    expect(Object.keys(sends[1])).toEqual(["id", "user_id", "task_id", "execution_id", "recipient", "notification_type", "status", "error_message", "created_at"]);
    expect(sends[1]).toMatchObject({ recipient: "r@example.com", created_at: "2031-01-02T00:00:00.123456+00:00", status: "failed", error_message: "boom" });
    expect(sends[2].created_at).toBe("2031-01-01T00:00:00+00:00");
    const byType = await call("GET", "/api/v1/notifications/sends?notification_type=email&limit=1&offset=1", { token: u.token });
    expect(byType.json).toMatchObject({ total: 2, sends: [{ id: s[0] }] });
    const byTask = await call("GET", `/api/v1/notifications/sends?task_id=${t2.replace(/-/g, "").toUpperCase()}`, { token: u.token });
    expect(byTask.json).toMatchObject({ total: 1, sends: [{ id: s[1] }] });
    expect((await call("GET", "/api/v1/notifications/sends?task_id=nope", { token: u.token })).status).toBe(500);
    expect((await call("GET", "/api/v1/notifications/sends?limit=-1", { token: u.token })).status).toBe(500);
  });

  // Cases checked against Python's uuid.UUID.
  it("parses task_id as uuid.UUID does", () => {
    const want = "0abcdef0-1234-4567-89ab-cdef01234567";
    for (const s of [want, want.toUpperCase(), `{${want}}`, `urn:uuid:${want}`, want.replace(/-/g, ""), `0x${"abcdef0123445678 9abcdef01234567".replace(" ", "")}`.slice(0, 32)])
      expect(() => pyUuid(s)).not.toThrow();
    expect(pyUuid(`{${want}}`)).toBe(want);
    expect(pyUuid(`0x${"0".repeat(29)}1`)).toBe("00000000-0000-0000-0000-000000000001");
    expect(pyUuid(`+${"0".repeat(30)}f`)).toBe("00000000-0000-0000-0000-00000000000f");
    expect(pyUuid(`${"0".repeat(15)}_${"0".repeat(16)}`)).toBe("00000000-0000-0000-0000-000000000000");
    expect(pyUuid(` ${"0".repeat(30)}1`)).toBe("00000000-0000-0000-0000-000000000001");
    for (const s of ["nope", "0".repeat(31), "g".repeat(32), `${"0".repeat(15)}__${"0".repeat(15)}`]) expect(() => pyUuid(s)).toThrow();
  });

  it("writes times as datetime.isoformat()", () => {
    expect(pyIso("2031-01-02T03:04:05.000000Z")).toBe("2031-01-02T03:04:05+00:00");
    expect(pyIso("2031-01-02T03:04:05.000100Z")).toBe("2031-01-02T03:04:05.000100+00:00");
    expect(pyIso(null)).toBe(null);
  });
});

// Watch-email opt-out: the signed-in setting, the unsubscribe link, and the
// link and headers the emails carry.
import { beforeAll, describe, expect, it } from "vitest";

import { renderConditionMet, renderVerification, renderWelcome } from "../src/deliver/email";
import { unsubscribeUrl, verifyUnsubscribe } from "../src/deliver/unsubscribe";
import { apiEnv, call, E, newUser, setupApi } from "./api-helpers";

beforeAll(setupApi);

const P = "/api/v1/notifications/email-preferences";
const SECRET = "synthetic-secret";
const API = "https://api.webwhen.ai";
const env = () => apiEnv({ UNSUBSCRIBE_SECRET: SECRET });
const NOW = Date.parse("2031-03-04T05:06:07.890Z");
const optedOutAt = (userId: string) => E.DB.prepare("SELECT email_opted_out_at AS v FROM users WHERE id = ?").bind(userId).first<string | null>("v");
const linkPath = async (userId: string) => (await unsubscribeUrl(API, SECRET, userId))!.slice(API.length);

describe("email preferences", () => {
  it("are on by default, and turn off and on for the caller only", async () => {
    const [u, other] = [await newUser(), await newUser()];
    expect((await call("GET", P, { token: u.token })).json).toEqual({ watch_emails: true });
    expect((await call("PUT", P, { token: u.token, body: { watch_emails: false } })).json).toEqual({ watch_emails: false });
    expect((await call("GET", P, { token: u.token })).json).toEqual({ watch_emails: false });
    expect(await optedOutAt(other.userId)).toBeNull();
    expect((await call("PUT", P, { token: u.token, body: { watch_emails: true } })).json).toEqual({ watch_emails: true });
    expect(await optedOutAt(u.userId)).toBeNull();
  });

  it("need a signed-in caller and a boolean", async () => {
    const u = await newUser();
    expect((await call("GET", P)).status).toBe(401);
    expect((await call("PUT", P, { body: { watch_emails: false } })).status).toBe(401);
    expect((await call("PUT", P, { token: u.token, body: {} })).status).toBe(422);
    expect(await optedOutAt(u.userId)).toBeNull();
  });

  it("does not claim to have saved for a caller with no user row", async () => {
    const u = await newUser();
    await E.DB.prepare("DELETE FROM users WHERE id = ?").bind(u.userId).run();
    expect((await call("PUT", P, { token: u.token, body: { watch_emails: false } })).status).toBe(404);
  });
});

describe("unsubscribe link", () => {
  it("GET asks and changes nothing; POST opts out, and a repeat keeps the first time", async () => {
    const u = await newUser();
    const path = await linkPath(u.userId);
    const page = await call("GET", path, { env: env() });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.text).toContain('<form method="post">');
    expect(await optedOutAt(u.userId)).toBeNull();

    // A mail client's one-click body, as RFC 8058 sends it.
    const oneClick = { raw: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" }, env: env() };
    expect((await call("POST", path, { ...oneClick, deps: { now: () => NOW } })).status).toBe(200);
    expect(await optedOutAt(u.userId)).toBe("2031-03-04T05:06:07.890000Z");
    expect((await call("POST", path, { ...oneClick, deps: { now: () => NOW + 60_000 } })).status).toBe(200);
    expect(await optedOutAt(u.userId)).toBe("2031-03-04T05:06:07.890000Z");
  });

  it("refuses a tampered, borrowed, missing or unsigned link", async () => {
    const [u, other] = [await newUser(), await newUser()];
    const path = await linkPath(u.userId);
    const flipped = path.slice(0, -1) + (path.endsWith("0") ? "1" : "0");
    const bad = [flipped, path.replace(u.userId, other.userId), path.split("&")[0], path.slice(0, -2), "/api/v1/unsubscribe"];
    for (const p of bad) {
      for (const method of ["GET", "POST"]) expect((await call(method, p, { env: env() })).status, `${method} ${p}`).toBe(400);
    }
    // No secret configured: nothing verifies, whatever the token.
    expect((await call("POST", path, { env: apiEnv({ UNSUBSCRIBE_SECRET: undefined }) })).status).toBe(400);
    expect(await verifyUnsubscribe("another-secret", u.userId, path.split("t=")[1])).toBe(false);
    expect(await optedOutAt(u.userId)).toBeNull();
    expect(await optedOutAt(other.userId)).toBeNull();
  });

  it("exists only with a secret and an https API", async () => {
    expect(await unsubscribeUrl(API, undefined, "u")).toBeNull();
    expect(await unsubscribeUrl(undefined, SECRET, "u")).toBeNull();
    expect(await unsubscribeUrl("http://localhost:8000", SECRET, "u")).toBeNull();
  });
});

describe("what emails carry", () => {
  it("both watch emails have the link and the one-click headers; a verification code has neither", async () => {
    const url = (await unsubscribeUrl(API, SECRET, "u1"))!;
    for (const mail of [renderConditionMet({ task_name: "W" }, url), renderWelcome({ task_name: "W" }, url)]) {
      expect(mail.headers).toEqual({ "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
      expect(mail.html).toContain(`href="${url.replaceAll("&", "&amp;")}"`);
      expect(mail.text).toContain(`Unsubscribe: ${url}`);
    }
    const plain = renderConditionMet({ task_name: "W" });
    expect(plain).not.toHaveProperty("headers");
    expect(plain.html + plain.text).not.toMatch(/unsubscribe/i);
    const code = renderVerification({ code: "123456", user_name: "", expires_in_minutes: 15 });
    expect(code).not.toHaveProperty("headers");
    expect(code.html + code.text).not.toMatch(/unsubscribe/i);
  });
});

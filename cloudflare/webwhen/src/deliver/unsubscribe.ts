// The unsubscribe link in watch emails: the user id and an HMAC over it, so the
// link works without a login and cannot be made for another user. It does not
// expire: a link in an old email must still work. Rotating
// UNSUBSCRIBE_SECRET breaks every link already sent.

export const UNSUBSCRIBE_PATH = "/api/v1/unsubscribe";

const encode = (s: string) => new TextEncoder().encode(s);
const message = (userId: string) => encode(`unsubscribe:${userId}`);
const importKey = (secret: string) => crypto.subtle.importKey("raw", encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

// null without a secret or an https API URL: the email then carries no link
// (Email Sending refuses a List-Unsubscribe that is not https).
export async function unsubscribeUrl(apiUrl: string | undefined, secret: string | undefined, userId: string): Promise<string | null> {
  if (!secret || !apiUrl?.startsWith("https://")) return null;
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await importKey(secret), message(userId)));
  const token = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${apiUrl.replace(/\/+$/, "")}${UNSUBSCRIBE_PATH}?u=${encodeURIComponent(userId)}&t=${token}`;
}

export async function verifyUnsubscribe(secret: string | undefined, userId: string, token: string): Promise<boolean> {
  if (!secret || !/^[0-9a-f]{64}$/.test(token)) return false;
  const mac = Uint8Array.from(token.match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", await importKey(secret), mac, message(userId));
}

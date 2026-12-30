// HMAC-SHA256 over "<timestamp>.<body>", sent as "t=<timestamp>,v1=<hex>":
// the format the Python service uses (notifications/webhook.py), so existing
// receivers keep verifying.

export async function sign(body: string, secret: string, timestamp: number): Promise<string> {
  // HMAC zero-pads its key to the block size, so an empty key signs as one
  // zero byte does; WebCrypto refuses an empty key, Python's hmac doesn't.
  // Python's secret.encode("utf-8") raises on a lone surrogate, where
  // TextEncoder would quietly write U+FFFD.
  if (/[\ud800-\udfff]/u.test(secret)) throw new Error("'utf-8' codec can't encode: surrogates not allowed");
  const raw = new TextEncoder().encode(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    raw.length ? raw : new Uint8Array(1),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${timestamp},v1=${hex}`;
}

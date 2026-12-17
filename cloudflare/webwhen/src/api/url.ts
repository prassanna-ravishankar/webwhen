// Pydantic's HttpUrl: rust-url parses it, and the WHATWG URL parser here is
// the same standard, so a valid input normalizes to URL.href (str(HttpUrl)).
// JS only throws "Invalid URL" on a failure, so the reason rust-url gives is
// worked out from the input's authority. Tested against answers recorded from
// pydantic (test/fixtures/url-corpus.json).
import type { Check } from "./validate";

const MAX_LENGTH = 2083;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
// The WHATWG parser strips leading and trailing C0 controls and spaces, and
// removes tabs and newlines anywhere.
const clean = (v: string) => v.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "").replace(/[\t\n\r]/g, "");
const SPECIAL = new Set(["http", "https", "ws", "wss", "ftp", "file"]);

// rust-url's ParseError for an input the WHATWG parser refused.
function parseError(v: string): string {
  const s = clean(v);
  const m = SCHEME.exec(s);
  if (!m || !SPECIAL.has(m[0].slice(0, -1).toLowerCase())) return "relative URL without a base";
  const rest = s.slice(m[0].length).replace(/^[/\\]+/, "");
  const authority = rest.split(/[/\\?#]/)[0];
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  if (host.startsWith("[")) {
    const close = host.indexOf("]");
    if (close < 0) return "invalid IPv6 address";
    const port = host.slice(close + 1);
    return port === "" || port === ":" || /^:\d+$/.test(port) ? (/^:\d+$/.test(port) && Number(port.slice(1)) > 65535 ? "invalid port number" : "invalid IPv6 address") : "invalid port number";
  }
  const colon = host.indexOf(":");
  const name = colon < 0 ? host : host.slice(0, colon);
  if (name === "") return "empty host";
  if (colon >= 0) {
    const port = host.slice(colon + 1);
    if (port !== "" && (!/^\d+$/.test(port) || Number(port) > 65535)) return "invalid port number";
  }
  // A host whose last label is numeric is parsed as IPv4.
  const labels = name.replace(/\.$/, "").split(".");
  if (/^(0[xX][0-9a-fA-F]*|\d+)$/.test(labels[labels.length - 1])) return "invalid IPv4 address";
  return "invalid international domain name";
}

// RFC 3492 decoding of one Punycode label body; null when malformed.
function punyDecode(input: string): number[] | null {
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  const out: number[] = [];
  const cut = input.lastIndexOf("-");
  for (const ch of cut > 0 ? input.slice(0, cut) : "") {
    if (ch.charCodeAt(0) >= 0x80) return null;
    out.push(ch.charCodeAt(0));
  }
  const digit = (c: number) => (c >= 48 && c < 58 ? c - 22 : c >= 65 && c < 91 ? c - 65 : c >= 97 && c < 123 ? c - 97 : base);
  const adapt = (delta: number, points: number, first: boolean) => {
    delta = first ? Math.floor(delta / damp) : delta >> 1;
    delta += Math.floor(delta / points);
    let k = 0;
    for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin));
    return k + Math.floor(((base - tMin + 1) * delta) / (delta + skew));
  };
  let n = 128, i = 0, bias = 72;
  for (let pos = cut > 0 ? cut + 1 : 0; pos < input.length; ) {
    const oldi = i;
    for (let w = 1, k = base; ; k += base) {
      if (pos >= input.length) return null;
      const d = digit(input.charCodeAt(pos++));
      if (d >= base) return null;
      i += d * w;
      if (i > 0x7fffffff) return null;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (d < t) break;
      w *= base - t;
    }
    bias = adapt(i - oldi, out.length + 1, oldi === 0);
    n += Math.floor(i / (out.length + 1));
    i %= out.length + 1;
    if (n > 0x10ffff) return null;
    out.splice(i++, 0, n);
  }
  return out;
}

// IDNA's check on an xn-- label the WHATWG parser passes through as is (UTS46,
// non-transitional): it must decode, to something not all ASCII, that its
// mapping (NFKC and lowercase, approximately) leaves unchanged, with no
// control or unassigned code points and no leading combining mark.
function validALabel(label: string): boolean {
  const cps = punyDecode(label.slice(4).toLowerCase());
  if (!cps || cps.length === 0 || cps.every((c) => c < 0x80)) return false;
  const u = String.fromCodePoint(...cps);
  return u === u.normalize("NFKC").toLowerCase() && !/[\p{C}.]/u.test(u) && !/^\p{M}/u.test(u);
}

export const httpUrl: Check<string> = (v, loc, errs) => {
  if (typeof v !== "string") {
    errs.push({ type: "url_type", loc, msg: "URL input should be a string or URL", input: v });
    return;
  }
  if (v.length > MAX_LENGTH) {
    errs.push({ type: "url_too_long", loc, msg: `URL should have at most ${MAX_LENGTH} characters`, input: v, ctx: { max_length: MAX_LENGTH } });
    return;
  }
  const parsing = (error: string) => errs.push({ type: "url_parsing", loc, msg: `Input should be a valid URL, ${error}`, input: v, ctx: { error } });
  if (v === "") return void parsing("input is empty");
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return void parsing(parseError(v));
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    errs.push({ type: "url_scheme", loc, msg: "URL scheme should be 'http' or 'https'", input: v, ctx: { expected_schemes: "'http' or 'https'" } });
    return;
  }
  if (url.hostname === "") return void parsing("empty host");
  if (url.hostname.split(".").some((l) => /^xn--/i.test(l) && !validALabel(l))) return void parsing("invalid international domain name");
  return url.href;
};

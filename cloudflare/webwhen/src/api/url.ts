// Pydantic's HttpUrl: rust-url parses it, and the WHATWG URL parser here
// follows the same standard, so a valid ASCII-host input normalizes to
// URL.href (str(HttpUrl)). JS only throws "Invalid URL" on a failure, so the
// reason rust-url gives is worked out from the input's authority. Tested
// against answers recorded from pydantic (test/fixtures/url-corpus.json).
//
// Refused with IDN_NOT_PORTED (url_parsing, as Python's IDNA errors are):
// hosts that are internationalized, as raw non-ASCII, percent-encoded
// non-ASCII or xn-- labels. The runtime's UTS46 tables differ from rust-url's
// (it maps away code points rust-url rejects, and checks no bidi rules), so
// these are not accepted at all. Python accepts the valid ones.
import { type Check, wellFormed } from "./validate";

export const IDN_NOT_PORTED = "internationalized domain names are not supported here";
const MAX_BYTES = 2083;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SPECIAL = new Set(["http", "https", "ws", "wss", "ftp", "file"]);
// WHATWG strips leading and trailing C0 controls and spaces, and removes tabs
// and newlines anywhere.
const clean = (v: string) => v.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "").replace(/[\t\n\r]/g, "");
// WHATWG's forbidden host code points (opaque hosts), and the domain ones,
// which add C0 controls, % and DEL.
const FORBIDDEN_HOST = /[\x00\t\n\r #/:<>?@[\\\]^|]/;
const FORBIDDEN_DOMAIN = /[\x00-\x20#/:<>?@[\\\]^|%\x7f]/;
// Code points UTS46 maps to nothing.
const IGNORED = /[\u00ad\u034f\u180b-\u180f\u200b\u2060\ufe00-\ufe0f\ufeff]/gu;

// The authority of a cleaned URL with a scheme: [userinfo@]host[:port].
function authority(s: string, scheme: string, special: boolean): string | null {
  const rest = s.slice(scheme.length + 1);
  if (special) return rest.replace(/^[/\\]+/, "").split(/[/\\?#]/)[0];
  return rest.startsWith("//") ? rest.slice(2).split(/[/?#]/)[0] : null;
}

// Split host and port, keeping an IPv6 literal whole.
function hostPort(hp: string): { host: string; port: string | null } {
  const end = hp.startsWith("[") ? hp.indexOf("]") + 1 : 0;
  const colon = hp.indexOf(":", end > 0 ? end : 0);
  return colon < 0 ? { host: hp, port: null } : { host: hp.slice(0, colon), port: hp.slice(colon + 1) };
}

const pctDecodedBytes = (s: string): number[] => {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
      out.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(...new TextEncoder().encode(s[i]));
  }
  return out;
};
const internationalHost = (host: string) => /[^\x00-\x7f]/.test(host) || pctDecodedBytes(host).some((b) => b >= 0x80);

// rust-url's ParseError for an input the WHATWG parser refused. The host is
// checked before the port, as rust-url does.
function parseError(v: string): string {
  const s = clean(v);
  const m = SCHEME.exec(s);
  if (!m) return "relative URL without a base";
  const scheme = m[0].slice(0, -1).toLowerCase();
  const special = SPECIAL.has(scheme);
  const auth = authority(s, scheme, special);
  if (auth === null) return "relative URL without a base";
  const at = auth.lastIndexOf("@");
  const { host, port } = hostPort(auth.slice(at + 1));
  const portBad = port !== null && port !== "" && (!/^\d+$/.test(port) || Number(port) > 65535);
  if (host === "") return special || at >= 0 || port !== null ? "empty host" : portBad ? "invalid port number" : "relative URL without a base";
  if (host.startsWith("[")) {
    if (!host.endsWith("]")) return "invalid IPv6 address";
    try {
      new URL(`https://${host}/`);
    } catch {
      return "invalid IPv6 address";
    }
    return portBad ? "invalid port number" : "invalid IPv6 address";
  }
  if (!special) return FORBIDDEN_HOST.test(host.replace(/%[0-9a-fA-F]{2}/g, "")) ? "invalid domain character" : portBad ? "invalid port number" : "relative URL without a base";
  // rust-url percent-decodes the host and runs UTS46 on it (an
  // internationalized host is not ported; see above), then parses IPv4,
  // then the port.
  const decoded = new TextDecoder().decode(new Uint8Array(pctDecodedBytes(host)));
  if (decoded.replace(IGNORED, "") === "") return "empty host";
  if (internationalHost(host) || decoded.split(".").some((l) => /^xn--/i.test(l))) return IDN_NOT_PORTED;
  if (FORBIDDEN_DOMAIN.test(decoded)) return "invalid international domain name";
  const labels = decoded.replace(/\.$/, "").split(".");
  if (/^(0[xX][0-9a-fA-F]*|\d+)$/.test(labels[labels.length - 1])) {
    try {
      new URL(`https://${host}/`);
    } catch {
      return "invalid IPv4 address";
    }
  }
  return portBad ? "invalid port number" : "invalid international domain name";
}

// rust-url leaves a literal ^ in the path, where the runtime encodes it as
// %5E: parse again with each ^ swapped for a private-use character the input
// doesn't contain, and put ^ back where that character's escape lands in the
// path. The path is found by position: it ends at the first ? or # of href
// (neither appears unescaped before it), and a bare ? or # is kept.
function pathCaret(v: string, url: URL): string {
  if (!v.includes("^")) return url.href;
  let cp = 0xe000;
  const esc = (c: number) => encodeURIComponent(String.fromCharCode(c));
  // Checked on the parsed href, which has the input's tabs and newlines
  // dropped and the character itself escaped.
  while (url.href.toUpperCase().includes(esc(cp))) cp++;
  let marked: URL;
  try {
    marked = new URL(v.replaceAll("^", String.fromCharCode(cp)));
  } catch {
    return url.href;
  }
  const href = url.href;
  const end = [href.indexOf("?"), href.indexOf("#"), href.length].filter((i) => i >= 0).reduce((a, b) => Math.min(a, b));
  const start = end - url.pathname.length;
  return href.slice(0, start) + marked.pathname.replaceAll(esc(cp), "^") + href.slice(end);
}

export const httpUrl: Check<string> = (v, loc, errs) => {
  if (typeof v !== "string") {
    errs.push({ type: "url_type", loc, msg: "URL input should be a string or URL", input: v });
    return;
  }
  wellFormed(v);
  // pydantic-core counts the UTF-8 bytes of the raw input.
  if (new TextEncoder().encode(v).length > MAX_BYTES) {
    errs.push({ type: "url_too_long", loc, msg: `URL should have at most ${MAX_BYTES} characters`, input: v, ctx: { max_length: MAX_BYTES } });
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
  // rust-url parses the host before pydantic checks the scheme, so an
  // internationalized host is refused first.
  const special = SPECIAL.has(url.protocol.slice(0, -1));
  const auth = authority(clean(v), url.protocol.slice(0, -1), special) ?? "";
  const rawHost = hostPort(auth.slice(auth.lastIndexOf("@") + 1)).host;
  if (special && (internationalHost(rawHost) || url.hostname.split(".").some((l) => /^xn--/i.test(l)))) return void parsing(IDN_NOT_PORTED);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    errs.push({ type: "url_scheme", loc, msg: "URL scheme should be 'http' or 'https'", input: v, ctx: { expected_schemes: "'http' or 'https'" } });
    return;
  }
  if (url.hostname === "") return void parsing("empty host");
  return pathCaret(v, url);
};

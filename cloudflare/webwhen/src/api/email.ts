// Pydantic's EmailStr (pydantic.networks.validate_email over email-validator
// 2.3, check_deliverability=False), ported for ASCII addresses: the
// "Name <addr>" unwrap and strip, the @-split, the local part as a dot-atom,
// the domain as a hostname with the length, TLD and special-use rules, and
// the normalized form. Tested against answers recorded from Python
// (test/fixtures/email-corpus.json).
//
// Not ported, and refused with NOT_PORTED (a 422 like Python's, with another
// reason): non-ASCII input and Punycode labels, which need Unicode
// normalization and IDNA; quoted local parts; bracketed domains other than a
// plain IPv4 address. Python rejects all of these too, except valid
// internationalized addresses, which the Worker does not accept.

export const NOT_PORTED = "This form of email address is not supported here.";

const MAX_EMAIL_LENGTH = 2048;
const EMAIL_MAX_LENGTH = 254;
const DOMAIN_MAX_LENGTH = 253;
const DNS_LABEL_LENGTH_LIMIT = 63;
const ATEXT = "a-zA-Z0-9_!#$%&'*+\\-/=?^`{|}~";
const ATEXT_DOT = new RegExp(`^[.${ATEXT}]$`);
const DOT_ATOM_TEXT = new RegExp(`^[${ATEXT}]+(?:\\.[${ATEXT}]+)*$`);
const HOSTNAME_CHAR = /^[a-zA-Z0-9\-.]$/;
const SPECIAL_USE = ["arpa", "invalid", "local", "localhost", "onion", "test"];
const CASE_INSENSITIVE_MAILBOX_NAMES = ["info", "marketing", "sales", "support", "abuse", "noc", "security", "postmaster", "hostmaster", "usenet", "news", "webmaster", "www", "uucp", "ftp"];
// pydantic's _build_pretty_email_regex, with \w as Unicode letters and digits.
const NAME_CHARS = "[\\p{L}\\p{N}_!#$%&'*+\\-/=?^`{|}~]";
// Python's whitespace (str.isspace, re's \s): wider than JS's \s and trim.
const PY_WS = "[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\p{Zs}\\u2028\\u2029]";
const pyStrip = (v: string) => v.replace(new RegExp(`^${PY_WS}+|${PY_WS}+$`, "gu"), "");
const pyRstrip = (v: string) => v.replace(new RegExp(`${PY_WS}+$`, "u"), "");
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
// Python's . (no DOTALL) refuses only \n.
const PRETTY = new RegExp(`^${PY_WS}*(?:((?:${NAME_CHARS}+${PY_WS}+)*${NAME_CHARS}+)|"((?:[^"]|")+)")?${PY_WS}*<([^\\n]+)>${PY_WS}*$`, "u");

class Invalid extends Error {}
const fail = (reason: string): never => {
  throw new Invalid(reason);
};

// safe_character_display for ASCII: printable characters as Python's repr,
// space by name, control characters as U+XXXX.
function show(c: string): string {
  if (c === "\\") return '"\\"';
  if (c === " ") return "SPACE";
  const code = c.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
  return c === "'" ? `"'"` : `'${c}'`;
}
// Python sorts the displayed strings; for these, code-unit order is the same.
const listed = (chars: Iterable<string>) => [...new Set([...chars].map(show))].sort().join(", ");
const tooMany = (s: string, limit: number) => {
  const diff = s.length - limit;
  return `(${diff} character${diff > 1 ? "s" : ""} too many)`;
};

function checkDotAtom(label: string, start: string, end: string, hostname: boolean): void {
  if (label.endsWith(".")) fail(end.replace("{}", "period"));
  if (label.startsWith(".")) fail(start.replace("{}", "period"));
  if (label.includes("..")) fail("An email address cannot have two periods in a row.");
  if (hostname) {
    if (label.endsWith("-")) fail(end.replace("{}", "hyphen"));
    if (label.startsWith("-")) fail(start.replace("{}", "hyphen"));
    if (label.includes(".-") || label.includes("-.")) fail("An email address cannot have a period and a hyphen next to each other.");
  }
}

// split_email for ASCII: split at the first unquoted special, then unquote.
function cutAt(text: string, specials: string[]): [string, string] {
  let inQuote = false;
  let escaped = false;
  let i = 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (inQuote) {
      if (c === "\\" && !escaped) escaped = true;
      else {
        if (c === '"' && !escaped) inQuote = false;
        escaped = false;
      }
    } else if (c === '"') inQuote = true;
    else if (specials.includes(c)) break;
  }
  if (i === text.length) fail("An email address must have an @-sign.");
  return [text.slice(0, i), text.slice(i)];
}

function unquote(text: string): { value: string; quoted: boolean } {
  if (!text.startsWith('"')) return { value: text, quoted: false };
  let value = "";
  let escaped = false;
  for (let i = 1; i < text.length; i++) {
    const c = text[i];
    if (escaped) {
      value += c;
      escaped = false;
    } else if (c === "\\") escaped = true;
    else if (c === '"') {
      if (i !== text.length - 1) fail(`Extra character(s) found after close quote: ${[...text.slice(i + 1)].map(show).join(", ")}`);
      break;
    } else value += c;
  }
  return { value, quoted: true };
}

function split(email: string): { display: string | null; local: string; domain: string } {
  const [left, right] = cutAt(email, ["@", "<"]);
  let display: string | null = null;
  let local = left;
  let domain = right;
  if (right.startsWith("<")) {
    const d = unquote(pyRstrip(left));
    display = d.value;
    if (!d.quoted) {
      const bad = [...display].filter((c) => (!ATEXT_DOT.test(c) && c !== " ") || c === ".");
      if (bad.length > 0) fail(`The display name contains invalid characters when not quoted: ${listed(bad)}.`);
    }
    const unsafe = [...display].filter((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
    if (unsafe.length > 0) fail(`The email address contains unsafe characters: ${[...new Set(unsafe)].sort().map(show).join(", ")}.`);
    if (!right.includes(">")) fail("An open angle bracket at the start of the email address has to be followed by a close angle bracket at the end.");
    const r = right.replace(/ +$/, "");
    if (!r.endsWith(">")) fail("There can't be anything after the email address.");
    [local, domain] = cutAt(r.slice(1).replace(/>+$/, ""), ["@"]);
  }
  if (domain.startsWith("@")) domain = domain.slice(1);
  const l = unquote(local);
  if (l.quoted) fail(NOT_PORTED);
  return { display, local: l.value, domain };
}

function localPart(local: string): string {
  if (local.length === 0) fail("There must be something before the @-sign.");
  if (DOT_ATOM_TEXT.test(local)) return CASE_INSENSITIVE_MAILBOX_NAMES.includes(local.toLowerCase()) ? local.toLowerCase() : local;
  const bad = [...local].filter((c) => !ATEXT_DOT.test(c));
  if (bad.length > 0) fail(`The email address contains invalid characters before the @-sign: ${listed(bad)}.`);
  checkDotAtom(local, "An email address cannot start with a {}.", "An email address cannot have a {} immediately before the @-sign.", false);
  return fail("The email address contains invalid characters before the @-sign.");
}

function domainName(domain: string): string {
  const bad = [...domain].filter((c) => !HOSTNAME_CHAR.test(c));
  if (bad.length > 0) fail(`The part after the @-sign contains invalid characters: ${listed(bad)}.`);
  checkDotAtom(domain, "An email address cannot have a {} immediately after the @-sign.", "An email address cannot end with a {}.", true);
  for (const label of domain.split(".")) {
    if (/^(?!xn)..--/i.test(label)) fail("An email address cannot have two letters followed by two dashes immediately after the @-sign or after a period, except Punycode.");
  }
  if (domain.split(".").some((label) => /^xn--/i.test(label))) fail(NOT_PORTED);
  if (domain.length > DOMAIN_MAX_LENGTH) {
    // Python compares with the lowercased (IDNA) form: if that differs, it counts bytes.
    const diff = domain.length - DOMAIN_MAX_LENGTH;
    fail(
      domain === domain.toLowerCase()
        ? `The email address is too long after the @-sign ${tooMany(domain, DOMAIN_MAX_LENGTH)}.`
        : `The email address is too long after the @-sign (${diff} byte${diff === 1 ? "" : "s"} too many after IDNA encoding).`,
    );
  }
  for (const label of domain.split(".")) {
    if (label.length > DNS_LABEL_LENGTH_LIMIT) fail(`After the @-sign, periods cannot be separated by so many characters ${tooMany(label, DNS_LABEL_LENGTH_LIMIT)}.`);
  }
  if (!domain.includes(".")) fail("The part after the @-sign is not valid. It should have a period.");
  if (!/[A-Za-z]$/.test(domain)) fail("The part after the @-sign is not valid. It is not within a valid top-level domain.");
  const lower = domain.toLowerCase();
  if (SPECIAL_USE.some((d) => lower === d || lower.endsWith(`.${d}`))) fail("The part after the @-sign is a special-use or reserved name that cannot be used with email.");
  return lower;
}

/** The normalized address, or the reason it is not a valid email address. */
export function validateEmail(value: string): { email: string } | { reason: string } {
  try {
    if (value.length > MAX_EMAIL_LENGTH) fail(`Length must not exceed ${MAX_EMAIL_LENGTH} characters`);
    const pretty = PRETTY.exec(value);
    const email = pyStrip(pretty ? pretty[3] : value);
    if (/[^\x00-\x7f]/.test(email)) fail(NOT_PORTED);
    const { display, local, domain } = split(email);
    const normalLocal = localPart(local);
    if (domain.length === 0) fail("There must be something after the @-sign.");
    if (domain.startsWith("[") && domain.endsWith("]")) fail(IPV4.test(domain.slice(1, -1)) ? "A bracketed IP address after the @-sign is not allowed here." : NOT_PORTED);
    const normalDomain = domainName(domain);
    const original = `${local}@${domain}`;
    if (original.length > EMAIL_MAX_LENGTH) fail(`The email address is too long ${tooMany(original, EMAIL_MAX_LENGTH)}.`);
    if (display !== null) fail("A display name and angle brackets around the email address are not permitted here.");
    return { email: `${normalLocal}@${normalDomain}` };
  } catch (e) {
    if (e instanceof Invalid) return { reason: e.message };
    throw e;
  }
}

// Python's json.loads on request bytes, and json.dumps(ensure_ascii=False,
// allow_nan=False, separators=(",", ":")) on what comes back: for routes that
// echo JSON a caller sent (webhooks /verify), where JSON.parse and
// JSON.stringify would answer differently. Python keeps dict key order,
// integers of any size (up to 4300 digits), float reprs, NaN and Infinity,
// and lone surrogates, and it reads UTF-16 and UTF-32 bodies.

export class PyInt {
  constructor(readonly digits: string) {}
}
export class PyFloat {
  constructor(readonly value: number) {}
}
// A str holding a surrogate code point of its own (from surrogatepass, or a
// \u escape not paired as Python pairs them). A JS string would merge two
// such neighbours into one character, so the fact is kept here: the str
// can't be encoded as UTF-8 and equals no well-formed string. As a dict key
// it is keyed by its JS text.
export class PyBadStr {
  constructor(readonly text: string) {}
}
// A dict, keyed by JS text, remembering which keys were PyBadStr.
export class PyDict extends Map<string, PyValue> {
  readonly badKeys = new Set<string>();
}
export type PyValue = null | boolean | string | PyBadStr | PyInt | PyFloat | PyValue[] | PyDict;

// json.JSONDecodeError; any other error from pyLoads is a ValueError Python
// doesn't catch where it catches this one.
export class PyJsonDecodeError extends Error {}

const INT_MAX_DIGITS = 4300;
// Nesting Python 3.11 (prod's) gets through on the deployed app before a
// RecursionError, a 500: measured with TestClient on webwhen.api.main:app,
// so approximate (uvicorn's stack differs a little). json.loads takes 981
// levels; rendering the echoed value, 976.
const LOADS_MAX_DEPTH = 981;
const DUMPS_MAX_DEPTH = 976;

// Decoded text, with the indices of surrogate code points the decoder let
// through (surrogatepass), which Python keeps as code points of their own.
type Decoded = { text: string; passed: Set<number> };

// json.detect_encoding.
function detectEncoding(b: Uint8Array): string {
  const starts = (...p: number[]) => p.every((x, i) => b[i] === x);
  if (starts(0x00, 0x00, 0xfe, 0xff) || starts(0xff, 0xfe, 0x00, 0x00)) return "utf-32";
  if (starts(0xfe, 0xff) || starts(0xff, 0xfe)) return "utf-16";
  if (starts(0xef, 0xbb, 0xbf)) return "utf-8-sig";
  if (b.length >= 4) {
    if (!b[0]) return b[1] ? "utf-16-be" : "utf-32-be";
    if (!b[1]) return b[2] || b[3] ? "utf-16-le" : "utf-32-le";
  } else if (b.length === 2) {
    if (!b[0]) return "utf-16-be";
    if (!b[1]) return "utf-16-le";
  }
  return "utf-8";
}

// bytes.decode(encoding, "surrogatepass"): lone surrogates survive.
function decode(b: Uint8Array): Decoded {
  let enc = detectEncoding(b);
  if (enc === "utf-8-sig") return utf8(b.subarray(3));
  if (enc === "utf-8") return utf8(b);
  const width = enc.startsWith("utf-16") ? 2 : 4;
  let le = enc.endsWith("-le");
  if (enc === "utf-16" || enc === "utf-32") {
    le = b[0] === 0xff;
    b = b.subarray(width);
  }
  if (b.length % width) throw new Error(`'${enc}' codec can't decode: truncated data`);
  let out = "";
  const passed = new Set<number>();
  for (let i = 0; i < b.length; i += width) {
    const u = width === 2 ? (le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]) : le ? (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0 : ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
    if (u > 0x10ffff) throw new Error(`'${enc}' codec can't decode: code point not in range`);
    // A UTF-32 surrogate is a code point of its own; in UTF-16 a high one
    // followed by a low one is a pair, as in Python.
    if (width === 4 && u >= 0xd800 && u <= 0xdfff) passed.add(out.length);
    out += width === 2 || u < 0x10000 ? String.fromCharCode(u) : String.fromCodePoint(u);
  }
  return { text: out, passed };
}

// Strict UTF-8, except that encoded surrogates (ED A0-BF xx) decode to lone
// surrogates, as surrogatepass does.
function utf8(b: Uint8Array): Decoded {
  const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let out = "";
  const passed = new Set<number>();
  let from = 0;
  for (let i = 0; i + 2 < b.length; i++) {
    if (b[i] === 0xed && b[i + 1] >= 0xa0 && b[i + 1] <= 0xbf && b[i + 2] >= 0x80 && b[i + 2] <= 0xbf) {
      out += dec.decode(b.subarray(from, i));
      passed.add(out.length);
      out += String.fromCharCode(0xd000 | ((b[i + 1] & 0x3f) << 6) | (b[i + 2] & 0x3f));
      i += 2;
      from = i + 1;
    }
  }
  return { text: out + dec.decode(b.subarray(from)), passed };
}

const WS = /[ \t\n\r]*/y;
const NUMBER = /(-?(?:0|[1-9]\d*))(\.\d+)?([eE][-+]?\d+)?/y;
const ESC: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

export function pyLoads(bytes: Uint8Array): PyValue {
  const { text: s, passed } = decode(bytes);
  let i = 0;
  const fail = (what: string): never => {
    throw new PyJsonDecodeError(`${what}: char ${i}`);
  };
  const ws = () => {
    WS.lastIndex = i;
    WS.exec(s);
    i = WS.lastIndex;
  };
  const str = (): string | PyBadStr => {
    let out = "";
    let bad = false;
    i++;
    for (;;) {
      const c = s[i];
      if (c === undefined) fail("Unterminated string");
      if (c === '"') {
        i++;
        return bad ? new PyBadStr(out) : out;
      }
      if (passed.has(i)) bad = true;
      if (c < " ") fail("Invalid control character");
      if (c !== "\\") {
        out += c;
        i++;
        continue;
      }
      const e = s[i + 1];
      if (e === "u") {
        const hex = s.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("Invalid \\uXXXX escape");
        // Python pairs a high \u escape only with a low \u escape right
        // after it; any other surrogate stays a code point of its own.
        const u = parseInt(hex, 16);
        const low = /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(s.slice(i + 6, i + 12));
        if (u >= 0xd800 && u <= 0xdbff && low) {
          out += String.fromCharCode(u, parseInt(low[1], 16));
          i += 12;
        } else {
          if (u >= 0xd800 && u <= 0xdfff) bad = true;
          out += String.fromCharCode(u);
          i += 6;
        }
      } else if (e !== undefined && e in ESC) {
        out += ESC[e];
        i += 2;
      } else fail("Invalid \\escape");
    }
  };
  const value = (depth: number): PyValue => {
    ws();
    const c = s[i];
    if (c === '"') return str();
    if ((c === "{" || c === "[") && depth >= LOADS_MAX_DEPTH) throw new Error("RecursionError: maximum recursion depth exceeded");
    if (c === "{") {
      const m = new PyDict();
      i++;
      ws();
      if (s[i] === "}") return i++, m;
      for (;;) {
        ws();
        if (s[i] !== '"') fail("Expecting property name enclosed in double quotes");
        const k = str();
        ws();
        if (s[i++] !== ":") fail("Expecting ':' delimiter");
        if (k instanceof PyBadStr) m.badKeys.add(k.text);
        m.set(k instanceof PyBadStr ? k.text : k, value(depth + 1));
        ws();
        if (s[i] === "}") return i++, m;
        if (s[i++] !== ",") fail("Expecting ',' delimiter");
      }
    }
    if (c === "[") {
      const a: PyValue[] = [];
      i++;
      ws();
      if (s[i] === "]") return i++, a;
      for (;;) {
        a.push(value(depth + 1));
        ws();
        if (s[i] === "]") return i++, a;
        if (s[i++] !== ",") fail("Expecting ',' delimiter");
      }
    }
    for (const [lit, v] of [["null", null], ["true", true], ["false", false], ["NaN", new PyFloat(NaN)], ["Infinity", new PyFloat(Infinity)], ["-Infinity", new PyFloat(-Infinity)]] as const) {
      if (s.startsWith(lit, i)) return (i += lit.length), v;
    }
    NUMBER.lastIndex = i;
    const n = NUMBER.exec(s);
    if (!n) return fail("Expecting value");
    i = NUMBER.lastIndex;
    if (n[2] || n[3]) return new PyFloat(Number(n[0]));
    // int(): past 4300 digits Python raises a ValueError, not a decode error.
    if (n[1].replace("-", "").length > INT_MAX_DIGITS) throw new Error("Exceeds the limit (4300 digits) for integer string conversion");
    return new PyInt(n[1] === "-0" ? "0" : n[1]);
  };
  const v = value(0);
  ws();
  if (i !== s.length) fail("Extra data");
  return v;
}

// float.__repr__: the shortest round-tripping digits, positional when the
// exponent is in [-4, 16), always with a fraction or an exponent.
export function pyFloatRepr(x: number): string {
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mant, expStr] = Math.abs(x).toExponential().split("e");
  const digits = mant.replace(".", "");
  const exp = Number(expStr);
  const sign = x < 0 ? "-" : "";
  if (exp >= -4 && exp < 16) {
    if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
    const int = digits.slice(0, exp + 1).padEnd(exp + 1, "0");
    return `${sign}${int}.${digits.slice(exp + 1) || "0"}`;
  }
  const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${sign}${m}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
}

const LONE_SURROGATE = /[\ud800-\udfff]/u;

// json.dumps as Starlette's JSONResponse renders, then .encode("utf-8"):
// NaN and Infinity raise, and so does a lone surrogate. depth counts the
// containers above v.
export function pyDumps(v: PyValue, depth = 0): string {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (v instanceof PyBadStr) throw new Error("'utf-8' codec can't encode: surrogates not allowed");
  if (typeof v === "string") {
    if (LONE_SURROGATE.test(v)) throw new Error("'utf-8' codec can't encode: surrogates not allowed");
    return JSON.stringify(v);
  }
  if (v instanceof PyInt) return v.digits;
  if (v instanceof PyFloat) {
    if (!Number.isFinite(v.value)) throw new Error("Out of range float values are not JSON compliant");
    return pyFloatRepr(v.value);
  }
  if (depth >= DUMPS_MAX_DEPTH) throw new Error("RecursionError: maximum recursion depth exceeded");
  if (Array.isArray(v)) return `[${v.map((x) => pyDumps(x, depth + 1)).join(",")}]`;
  return `{${[...v].map(([k, x]) => `${pyDumps(v.badKeys.has(k) ? new PyBadStr(k) : k)}:${pyDumps(x, depth + 1)}`).join(",")}}`;
}

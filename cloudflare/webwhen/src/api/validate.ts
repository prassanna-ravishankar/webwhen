// Request validation that answers as FastAPI does: every error in one 422,
// path first, then query, then body in model field order, each in Pydantic's
// shape ({type, loc, msg, input, ctx?}). The checks implement the Pydantic
// types the routes use, in Pydantic's lax mode.
import { HttpError } from "./http";

export type Loc = (string | number)[];
export interface PyError {
  type: string;
  loc: Loc;
  msg: string;
  input: unknown;
  ctx?: Record<string, unknown>;
}

// A check returns the parsed value, or pushes errors and returns undefined.
export type Check<T = unknown> = (v: unknown, loc: Loc, errs: PyError[]) => T | undefined;

const isDict = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const quoted = (values: readonly string[]) =>
  values.length === 1 ? `'${values[0]}'` : `${values.slice(0, -1).map((x) => `'${x}'`).join(", ")} or '${values.at(-1)}'`;

export const str: Check<string> = (v, loc, errs) => {
  if (typeof v === "string") return v;
  errs.push({ type: "string_type", loc, msg: "Input should be a valid string", input: v });
};

// Pydantic's EmailStr: email-validator's syntax checks, the common ones
// (an @-sign, both parts, a dotted domain ending in a letter, no special-use
// name). The value is normalized as EmailStr does for ASCII: domain lowercased.
const SPECIAL_USE = ["arpa", "invalid", "local", "localhost", "onion", "test"];
export function emailReason(v: string): string | null {
  const at = v.lastIndexOf("@");
  if (at < 0) return "An email address must have an @-sign.";
  const domain = v.slice(at + 1).toLowerCase();
  if (at === 0) return "There must be something before the @-sign.";
  if (!domain) return "There must be something after the @-sign.";
  if (!domain.includes(".")) return "The part after the @-sign is not valid. It should have a period.";
  if (!/[a-z]$/.test(domain)) return "The part after the @-sign is not valid. It is not within a valid top-level domain.";
  if (SPECIAL_USE.some((d) => domain === d || domain.endsWith(`.${d}`))) {
    return "The part after the @-sign is a special-use or reserved name that cannot be used with email.";
  }
  return null;
}

export const emailStr: Check<string> = (v, loc, errs) => {
  const s = str(v, loc, errs);
  if (s === undefined) return;
  const reason = emailReason(s);
  if (reason === null) return `${s.slice(0, s.lastIndexOf("@"))}@${s.slice(s.lastIndexOf("@") + 1).toLowerCase()}`;
  errs.push({ type: "value_error", loc, msg: `value is not a valid email address: ${reason}`, input: v, ctx: { reason } });
};

export const nullable =
  <T>(check: Check<T>): Check<T | null> =>
  (v, loc, errs) =>
    v === null ? null : check(v, loc, errs);

const TRUE = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE = new Set(["0", "off", "f", "false", "n", "no"]);
export const bool: Check<boolean> = (v, loc, errs) => {
  if (typeof v === "boolean") return v;
  if (v === 0 || v === 1) return v === 1;
  if (typeof v === "string" || typeof v === "number") {
    const s = typeof v === "string" ? v.toLowerCase() : "";
    if (TRUE.has(s)) return true;
    if (FALSE.has(s)) return false;
    errs.push({ type: "bool_parsing", loc, msg: "Input should be a valid boolean, unable to interpret input", input: v });
    return;
  }
  errs.push({ type: "bool_type", loc, msg: "Input should be a valid boolean", input: v });
};

export function enumOf<T extends string>(values: readonly T[], type: "enum" | "literal_error" = "enum"): Check<T> {
  const expected = quoted(values);
  return (v, loc, errs) => {
    if (typeof v === "string" && (values as readonly string[]).includes(v)) return v as T;
    errs.push({ type, loc, msg: `Input should be ${expected}`, input: v, ctx: { expected } });
  };
}

export function listOf<T>(item: Check<T>): Check<T[]> {
  return (v, loc, errs) => {
    if (!Array.isArray(v)) {
      errs.push({ type: "list_type", loc, msg: "Input should be a valid list", input: v });
      return;
    }
    const before = errs.length;
    const out = v.map((x, i) => item(x, [...loc, i], errs)) as T[];
    return errs.length === before ? out : undefined;
  };
}

export const dict: Check<Record<string, unknown>> = (v, loc, errs) => {
  if (isDict(v)) return v;
  errs.push({ type: "dict_type", loc, msg: "Input should be a valid dictionary", input: v });
};

export function dictOf<T>(value: Check<T>): Check<Record<string, T>> {
  return (v, loc, errs) => {
    const d = dict(v, loc, errs);
    if (!d) return;
    const before = errs.length;
    const out = Object.fromEntries(Object.entries(d).map(([k, x]) => [k, value(x, [...loc, k], errs)]));
    return errs.length === before ? (out as Record<string, T>) : undefined;
  };
}

// A Pydantic model: fields in declaration order. A field with a default is
// filled when absent; a field without one is required, or, when `optional`,
// left out (exclude_unset).
export type Field = { check: Check; default?: () => unknown; optional?: true };
export function model(fields: Record<string, Field>): Check<Record<string, unknown>> {
  return (v, loc, errs) => {
    if (!isDict(v)) {
      errs.push({ type: "model_attributes_type", loc, msg: "Input should be a valid dictionary or object to extract fields from", input: v });
      return;
    }
    const before = errs.length;
    const out: Record<string, unknown> = {};
    for (const [name, f] of Object.entries(fields)) {
      if (!(name in v)) {
        if (f.default) out[name] = f.default();
        else if (!f.optional) errs.push({ type: "missing", loc: [...loc, name], msg: "Field required", input: v });
        continue;
      }
      out[name] = f.check(v[name], [...loc, name], errs);
    }
    return errs.length === before ? out : undefined;
  };
}

// UUIDs as Pydantic parses them: hyphenated, simple (32 hex), braced or
// urn:uuid:, any case. The value is returned in canonical lowercase form.
export const uuid: Check<string> = (v, loc, errs) => {
  if (typeof v !== "string") {
    errs.push({ type: "uuid_type", loc, msg: "UUID input should be a string, bytes or UUID object", input: v });
    return;
  }
  const s = v.replace(/^urn:uuid:/i, "").replace(/^\{(.*)\}$/, "$1");
  const bad = /[^0-9a-fA-F-]/.exec(s);
  let error: string | null = null;
  if (bad) error = `invalid character: found \`${bad[0]}\` at ${bad.index + 1}`;
  else if (!/^[0-9a-fA-F]{32}$/.test(s) && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s)) {
    error = s.includes("-") ? "invalid group count or length" : `invalid length: expected length 32 for simple format, found ${s.length}`;
  }
  if (error) {
    errs.push({ type: "uuid_parsing", loc, msg: `Input should be a valid UUID, ${error}`, input: v, ctx: { error } });
    return;
  }
  const hex = s.replace(/-/g, "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

// A query integer (always a string on the wire), with Query(ge, le) bounds.
export function int(bounds: { ge?: number; le?: number } = {}): Check<number> {
  return (v, loc, errs) => {
    // Pydantic also takes digit groups (1_000) and a zero fraction (5.0).
    const s = typeof v === "string" ? v.trim() : "";
    if (!/^[+-]?\d+(_\d+)*(\.0*)?$/.test(s)) {
      errs.push({ type: "int_parsing", loc, msg: "Input should be a valid integer, unable to parse string as an integer", input: v });
      return;
    }
    const n = Number(s.replace(/_/g, ""));
    if (bounds.ge !== undefined && n < bounds.ge) {
      errs.push({ type: "greater_than_equal", loc, msg: `Input should be greater than or equal to ${bounds.ge}`, input: v, ctx: { ge: bounds.ge } });
      return;
    }
    if (bounds.le !== undefined && n > bounds.le) {
      errs.push({ type: "less_than_equal", loc, msg: `Input should be less than or equal to ${bounds.le}`, input: v, ctx: { le: bounds.le } });
      return;
    }
    return n;
  };
}

// The request body as FastAPI reads it (strict_content_type): absent is
// missing; a body declared as JSON is parsed; anything else, including a body
// with no content type, is passed on as text and fails the model.
type Body = { kind: "missing" } | { kind: "invalid"; pos: number; error: string } | { kind: "value"; value: unknown };
export async function readBody(req: Request): Promise<Body> {
  const text = await req.text();
  if (text === "") return { kind: "missing" };
  const type = req.headers.get("content-type");
  const isJson = type !== null && /^application\/([\w.+-]*\+)?json\b/i.test(type.split(";")[0].trim());
  if (!isJson) return { kind: "value", value: text };
  try {
    return { kind: "value", value: JSON.parse(text) };
  } catch (e) {
    const pos = /position (\d+)/.exec(String(e));
    return { kind: "invalid", pos: pos ? Number(pos[1]) : 0, error: (e as Error).message };
  }
}

export interface Spec {
  path?: Record<string, Check>;
  query?: Record<string, Field>;
  body?: Check<Record<string, unknown>>;
}

export interface Parsed {
  path: Record<string, unknown>;
  query: Record<string, unknown>;
  body: Record<string, unknown>;
}

// Validate a request against a spec; raise one 422 with every error.
export async function parse(req: Request, params: Record<string, string>, spec: Spec): Promise<Parsed> {
  const errs: PyError[] = [];
  const path: Record<string, unknown> = {};
  for (const [name, check] of Object.entries(spec.path ?? {})) path[name] = check(params[name], ["path", name], errs);
  const query: Record<string, unknown> = {};
  const search = new URL(req.url).searchParams;
  for (const [name, f] of Object.entries(spec.query ?? {})) {
    // Starlette's QueryParams.get: the last value of a repeated parameter.
    const raw = search.getAll(name).at(-1) ?? null;
    if (raw === null) query[name] = f.default ? f.default() : undefined;
    else query[name] = f.check(raw, ["query", name], errs);
  }
  let body: Record<string, unknown> = {};
  if (spec.body) {
    const b = await readBody(req);
    if (b.kind === "missing") errs.push({ type: "missing", loc: ["body"], msg: "Field required", input: null });
    else if (b.kind === "invalid") errs.push({ type: "json_invalid", loc: ["body", b.pos], msg: "JSON decode error", input: {}, ctx: { error: b.error } });
    else body = spec.body(b.value, ["body"], errs) ?? {};
  }
  if (errs.length > 0) throw new HttpError(422, errs);
  return { path, query, body };
}

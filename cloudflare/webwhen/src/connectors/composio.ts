// Composio's connected-accounts API, as connectors/client.py reaches it
// through the Composio SDK 0.11.5 and its Stainless HTTP client 1.33.0:
// the same requests, retries and response handling. The SDK's behaviour is
// recorded in test/fixtures/composio-wire.json by make_composio_wire.py.
//
// Errors keep Python's split: ComposioClientError is what webwhen raises
// itself (no key, a response missing what it needs), which callers catch;
// anything else (an HTTP error after retries, a malformed shape the SDK
// trips on, an ACTIVE account already present) is a plain Error, which in
// Python escapes the routers as a 500.
import { getToolkit } from "./registry";

export const CONNECTION_STATUSES = ["INITIALIZING", "INITIATED", "ACTIVE", "FAILED", "EXPIRED", "INACTIVE"] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

export interface Connection {
  connectedAccountId: string;
  toolkitSlug: string;
  status: ConnectionStatus;
  statusReason: string | null;
}

export interface ConnectionInitiation {
  connectedAccountId: string;
  status: ConnectionStatus;
  redirectUrl: string | null;
}

// The headers composio 0.11.5 (HttpClient, provider "openai") and
// composio_client 1.33.0 send. Left out: x-stainless-os, -arch, -runtime and
// -runtime-version, which describe the Python host, not the client.
const SDK_HEADERS: Record<string, string> = {
  accept: "application/json",
  "user-agent": "HttpClient/Python 1.33.0",
  "x-stainless-lang": "python",
  "x-stainless-package-version": "1.33.0",
  "x-stainless-async": "false",
  "x-framework": "openai",
  "x-source": "PYTHON_SDK",
  "x-runtime": "LOCAL_CPYTHON",
  "x-sdk-version": "0.11.5",
};

// httpx's query encoding (urllib's quote_plus): only A-Z a-z 0-9 _ . - ~
// stay as they are, and a space is "+".
function formEncode(v: string): string {
  return encodeURIComponent(v)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replaceAll("%20", "+");
}

// urllib's quote(value, safe="!$&'()*+,;=:@"), as Stainless's path_template.
function pathEncode(v: string): string {
  return encodeURIComponent(v).replace(/%(24|26|2B|2C|3B|3D|3A|40)/g, (m) => decodeURIComponent(m));
}

function pyTruthy(v: unknown): boolean {
  if (Array.isArray(v) || typeof v === "string") return v.length > 0;
  if (isObj(v)) return Object.keys(v).length > 0;
  return Boolean(v);
}

export class ComposioClientError extends Error {}

export interface ComposioPorts {
  apiKey: string | null;
  baseUrl?: string;
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
  sleep?(ms: number): Promise<void>;
  random?(): number;
}

const BASE_URL = "https://backend.composio.dev";
const MAX_RETRIES = 2;
const MAX_PAGES = 50;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// Stainless's _should_retry: x-should-retry decides when present; else 408,
// 409, 429 and 5xx retry.
function shouldRetry(r: Response): boolean {
  const h = r.headers.get("x-should-retry");
  if (h === "true") return true;
  if (h === "false") return false;
  return r.status === 408 || r.status === 409 || r.status === 429 || r.status >= 500;
}

// Stainless's _calculate_retry_timeout, in ms: retry-after-ms or
// retry-after (seconds or an HTTP date) when within 60 s, else
// min(0.5 * 2^n, 8) s with up to 25% jitter off.
function retryDelay(r: Response | null, retriesDone: number, random: () => number, now: number): number {
  const ms = Number(r?.headers.get("retry-after-ms"));
  let s: number | null = Number.isFinite(ms) && r?.headers.get("retry-after-ms") ? ms / 1000 : null;
  const ra = r?.headers.get("retry-after");
  if (s === null && ra) {
    const n = Number(ra);
    s = Number.isFinite(n) ? n : (Date.parse(ra) - now) / 1000;
  }
  if (s !== null && s > 0 && s <= 60) return s * 1000;
  return Math.min(0.5 * 2 ** retriesDone, 8) * (1 - 0.25 * random()) * 1000;
}

export class Composio {
  constructor(private readonly p: ComposioPorts) {}

  private key(): string {
    if (!this.p.apiKey) throw new ComposioClientError("COMPOSIO_API_KEY is not configured");
    return this.p.apiKey;
  }

  // One SDK call: up to 2 retries; a non-2xx after them is an error that
  // names only the status (Composio's body could echo request data).
  private async call(method: string, path: string, query?: Record<string, string>, body?: unknown): Promise<unknown> {
    const key = this.key();
    const qs = query
      ? Object.entries(query)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([k, v]) => `${formEncode(k)}=${formEncode(v)}`)
          .join("&")
      : "";
    const url = `${this.p.baseUrl ?? BASE_URL}${path}${qs ? `?${qs}` : ""}`;
    const sleep = this.p.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const random = this.p.random ?? Math.random;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = {
        ...SDK_HEADERS,
        "x-api-key": key,
        "x-stainless-retry-count": String(attempt),
        "x-request-id": crypto.randomUUID().replaceAll("-", ""),
      };
      if (body !== undefined || method === "DELETE") headers["content-type"] = "application/json";
      let res: Response | null = null;
      try {
        // No timeout: Composio(api_key=...) builds its client with timeout=None.
        res = await this.p.fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      } catch (e) {
        // A timeout or connection error retries too.
        if (attempt >= MAX_RETRIES) throw new Error(`Composio ${method} ${path}: ${(e as Error).name}`);
      }
      if (res) {
        if (res.ok) {
          // Stainless: a media type ending in "json" (case-sensitive) is
          // parsed and a parse error escapes; any other type is parsed if it
          // can be, else returned as text.
          const text = await res.text();
          const media = (res.headers.get("content-type") ?? "*").split(";")[0];
          try {
            return JSON.parse(text);
          } catch {
            if (media.endsWith("json")) throw new Error(`Composio ${method} ${path}: response is not JSON`);
            return text;
          }
        }
        if (attempt >= MAX_RETRIES || !shouldRetry(res)) throw new Error(`Composio ${method} ${path}: HTTP ${res.status}`);
        await res.body?.cancel();
      }
      await sleep(retryDelay(res, attempt, random, Date.now()));
    }
  }

  // list_user_connections: every page, malformed items skipped.
  async listConnections(userId: string): Promise<Connection[]> {
    const out: Connection[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const q: Record<string, string> = { user_ids: userId };
      if (cursor) q.cursor = cursor;
      const resp = await this.call("GET", "/api/v3/connected_accounts", q);
      const items = isObj(resp) ? resp.items : undefined;
      if (items === undefined || items === null) throw new ComposioClientError("Composio list response missing 'items'");
      // Python iterates whatever it gets: a string or an object yields no
      // well-formed item; a number or a bool is a TypeError.
      if (typeof items !== "string" && !isObj(items) && !Array.isArray(items)) throw new Error("Composio list response 'items' is not iterable");
      for (const item of Array.isArray(items) ? items : []) {
        const it = isObj(item) ? item : {};
        const tk = typeof it.toolkit === "string" ? it.toolkit : isObj(it.toolkit) ? it.toolkit.slug : undefined;
        if (!it.id || !it.status) {
          console.warn("Skipping malformed Composio item");
          continue;
        }
        if (!tk) {
          console.warn("Skipping Composio connection with missing toolkit");
          continue;
        }
        out.push(connection(it.id, tk, it.status, it.status_reason ?? null));
      }
      cursor = isObj(resp) && resp.next_cursor ? String(resp.next_cursor) : null;
      if (!cursor) return out;
    }
    throw new ComposioClientError(`list_user_connections exceeded ${MAX_PAGES} pages`);
  }

  // initiate_connection: the SDK's initiate refuses when the user already
  // has an ACTIVE account for the auth config, then creates one.
  async initiate(userId: string, toolkitSlug: string, callbackUrl: string | null): Promise<ConnectionInitiation> {
    const toolkit = getToolkit(toolkitSlug);
    if (!toolkit) throw new ComposioClientError(`Unknown toolkit: ${toolkitSlug}`);
    const active = await this.call("GET", "/api/v3/connected_accounts", { user_ids: userId, auth_config_ids: toolkit.authConfigId, statuses: "ACTIVE" });
    // The SDK's `if items:`: Python truthiness.
    // A body that is not an object has no .items: an AttributeError, no POST.
    if (!isObj(active)) throw new Error("Composio list response is not an object");
    if (pyTruthy(active.items)) {
      throw new Error(`Multiple connected accounts found for user in auth config ${toolkit.authConfigId}`);
    }
    const connection: Obj = { user_id: userId };
    if (callbackUrl !== null) connection.callback_url = callbackUrl;
    const resp = await this.call("POST", "/api/v3/connected_accounts", undefined, { auth_config: { id: toolkit.authConfigId }, connection });
    // response.connection_data.val: a missing level is an AttributeError.
    const data = isObj(resp) ? resp.connectionData : undefined;
    if (!isObj(data) || !isObj(data.val)) throw new Error("Composio create response has no connectionData.val");
    const val = data.val;
    const id = resp && isObj(resp) ? resp.id : undefined;
    if (!id || !val.status) throw new ComposioClientError(`initiate response missing id or status for ${toolkitSlug}`);
    // The SDK's connection_data union carries redirect_url only on the
    // OAUTH2 + INITIATED variant, with a string (alias first). The SDK's full
    // rule is a pydantic smart-union over every scheme (OAUTH1 and others can
    // carry one too, given their own required fields); all three webwhen
    // auth configs are OAUTH2, so only this variant is ported.
    const raw = val.redirectUrl ?? val.redirect_url;
    const redirect = data.authScheme === "OAUTH2" && val.status === "INITIATED" && typeof raw === "string" ? raw : null;
    if (typeof id !== "string") throw new Error("connected_account_id is not a string");
    return { connectedAccountId: id, status: status(val.status), redirectUrl: redirect };
  }

  async deleteConnection(connectedAccountId: string): Promise<void> {
    // Stainless's path_template: "." and ".." are refused before sending.
    if (connectedAccountId === "." || connectedAccountId === "..") throw new Error("Composio path segment is a dot segment");
    await this.call("DELETE", `/api/v3/connected_accounts/${pathEncode(connectedAccountId)}`);
  }
}

// The pydantic models' validation: a status outside the enum, or an id or
// reason of the wrong type, is a ValidationError.
function status(v: unknown): ConnectionStatus {
  if (typeof v !== "string" || !(CONNECTION_STATUSES as readonly string[]).includes(v)) throw new Error("invalid connection status");
  return v as ConnectionStatus;
}
function connection(id: unknown, toolkit: unknown, st: unknown, reason: unknown): Connection {
  if (typeof id !== "string" || typeof toolkit !== "string") throw new Error("invalid connection id or toolkit");
  if (reason !== null && typeof reason !== "string") throw new Error("invalid status_reason");
  return { connectedAccountId: id, toolkitSlug: toolkit, status: status(st), statusReason: reason };
}

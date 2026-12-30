// /api/v1/webhooks: api/routers/webhooks.py over D1. The caller's default
// webhook, a signed test delivery, the challenge echo and delivery history.
import { postWebhook, webhookBody, type WebhookEvent } from "../deliver/webhook";
import { type ApiCtx, caller, tokenUrlsafe, validated } from "./ctx";
import { HttpError, type Route } from "./http";
import { PyBadStr, PyJsonDecodeError, pyDumps, pyLoads, type PyValue } from "./pyjson";
import { httpUrl } from "./url";
import { pyIso, pyUuid } from "./verification";
import { bool, int, model, nullable, str } from "./validate";

type Row = Record<string, unknown>;

const W = "/api/v1/webhooks";
const RL_5 = { binding: "RL_5", limit: "5 per 1 minute", key: "user_or_ip" } as const;

// The caller's row; Python subscripts a missing one (a 500).
async function userRow(c: ApiCtx, cols: string): Promise<Row> {
  const row = await c.db.prepare(`SELECT ${cols} FROM users WHERE id = ?`).bind(caller(c).id).first<Row>();
  if (!row) throw new Error("user row not found");
  return row;
}

const enabledOut = (v: unknown) => (v === null || v === undefined ? null : v === 1 || v === true);

async function getConfig(c: ApiCtx): Promise<unknown> {
  const row = await userRow(c, "webhook_url, webhook_enabled, webhook_secret");
  return { url: row.webhook_url || null, secret: row.webhook_secret ?? null, enabled: enabledOut(row.webhook_enabled) };
}

async function putConfig(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { body } = await validated(c, params, {
    body: model({ webhook_url: { check: nullable(httpUrl), default: () => null }, enabled: { check: bool, default: () => false } }),
  });
  const current = await userRow(c, "webhook_secret");
  // A secret is made the first time a URL is set, and kept after.
  let secret = (current.webhook_secret as string | null) ?? null;
  if (body.webhook_url && !secret) secret = tokenUrlsafe(32);
  await c.db
    .prepare("UPDATE users SET webhook_url = ?, webhook_enabled = ?, webhook_secret = ? WHERE id = ?")
    .bind(body.webhook_url ?? null, body.enabled ? 1 : 0, secret, caller(c).id)
    .run();
  return { url: body.webhook_url ?? null, secret, enabled: body.enabled };
}

// datetime.utcnow().isoformat(): naive, microseconds only when not zero.
function naiveIso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.000Z$/, "").replace(/\.(\d{3})Z$/, ".$1000");
}

async function testWebhook(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { body } = await validated(c, params, { body: model({ webhook_url: { check: httpUrl }, webhook_secret: { check: str } }) });
  const hex = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = c.now();
  const event: WebhookEvent = {
    id: `test_${hex}`,
    event_type: "task.condition_met",
    created_at: Math.floor(now / 1000),
    object: "event",
    api_version: "v1",
    data: {
      task: { id: "test_task_id", name: "Test Task", search_query: "Test query", condition_description: "Test condition" },
      execution: { id: "test_execution_id", notification: "Test notification text", completed_at: naiveIso(now) },
      result: { answer: "Test answer", grounding_sources: [] },
    },
  };
  const r = await postWebhook({ fetch: c.fetch, now: c.now }, { url: body.webhook_url as string, secret: body.webhook_secret as string, headers: {}, fingerprint: "" }, webhookBody(event), event);
  if (r.ok) return { success: true, message: `Webhook delivered successfully (HTTP ${r.httpStatus})` };
  throw new HttpError(400, `Webhook delivery failed: ${r.error}`);
}

// Python's `key in body` and `body[key]` on whatever JSON arrived: a dict is
// looked up; a string is searched for the substring and a list for the
// element, and then subscripting either with a string raises (a 500), as
// does `in` on a number, a boolean or null.
function pyIn(key: string, body: PyValue): boolean {
  if (typeof body === "string") return body.includes(key);
  if (body instanceof PyBadStr) return body.text.includes(key);
  if (Array.isArray(body)) return body.some((v) => v === key);
  if (body instanceof Map) return body.has(key);
  throw new Error("argument is not iterable");
}
function pyGet(body: PyValue, key: string): PyValue | undefined {
  if (body instanceof Map) return body.get(key);
  throw new Error("indices must be integers");
}

async function verifyWebhook(c: ApiCtx): Promise<unknown> {
  // request.json() is json.loads on the body bytes, whatever the content
  // type; only its JSONDecodeError is caught.
  let body: PyValue;
  try {
    body = pyLoads(new Uint8Array(await c.req.arrayBuffer()));
  } catch (e) {
    if (e instanceof PyJsonDecodeError) throw new HttpError(400, "Invalid verification request: not valid JSON");
    throw e;
  }
  const echo = (v: PyValue) => new Response(`{"challenge":${pyDumps(v)}}`, { headers: { "content-type": "application/json" } });
  if (pyIn("challenge", body)) return echo(pyGet(body, "challenge") as PyValue);
  if (pyIn("type", body) && pyGet(body, "type") === "url_verification") return echo((body as Map<string, PyValue>).get("challenge") ?? "");
  return { message: "Verification endpoint" };
}

async function deliveries(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { query } = await validated(c, params, {
    query: { task_id: { check: nullable(str), default: () => null }, limit: { check: int(), default: () => 50 } },
  });
  const limit = query.limit as number;
  const cols = "wd.id, wd.task_id, wd.webhook_url, wd.http_status, wd.attempt_number, wd.delivered_at, wd.failed_at, wd.error_message, wd.created_at";
  let rows: Row[];
  if (query.task_id) {
    const taskId = pyUuid(query.task_id as string);
    const task = await c.db.prepare("SELECT id FROM tasks WHERE id = ? AND user_id = ?").bind(taskId, caller(c).id).first();
    if (!task) throw new HttpError(404, "Task not found");
    // Postgres refuses a negative LIMIT: a 500.
    if (limit < 0) throw new Error("LIMIT must not be negative");
    rows = (await c.db.prepare(`SELECT ${cols} FROM webhook_deliveries wd WHERE wd.task_id = ? ORDER BY wd.created_at DESC NULLS FIRST LIMIT ?`).bind(taskId, limit).all<Row>()).results;
  } else {
    if (limit < 0) throw new Error("LIMIT must not be negative");
    rows = (
      await c.db
        .prepare(`SELECT ${cols} FROM webhook_deliveries wd JOIN tasks t ON wd.task_id = t.id WHERE t.user_id = ? ORDER BY wd.created_at DESC NULLS FIRST LIMIT ?`)
        .bind(caller(c).id, limit)
        .all<Row>()
    ).results;
  }
  return rows.map((r) => ({ ...r, delivered_at: pyIso(r.delivered_at), failed_at: pyIso(r.failed_at), created_at: pyIso(r.created_at) }));
}

export const webhookRoutes: Route<ApiCtx>[] = [
  { method: "GET", path: `${W}/config`, auth: "user", status: 200, raises: [], handle: (c) => getConfig(c) },
  { method: "PUT", path: `${W}/config`, auth: "user", status: 200, raises: [], handle: putConfig },
  { method: "POST", path: `${W}/test`, auth: "user", rateLimit: RL_5, status: 200, raises: [400], handle: testWebhook },
  { method: "POST", path: `${W}/verify`, auth: "none", status: 200, raises: [400], handle: (c) => verifyWebhook(c) },
  { method: "GET", path: `${W}/deliveries`, auth: "user", status: 200, raises: [404], handle: deliveries },
];

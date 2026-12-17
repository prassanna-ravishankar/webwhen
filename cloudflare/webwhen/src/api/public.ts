// Routes without auth: public task discovery and its RSS feed
// (api/routers/public_tasks.py), templates (templates.py), the waitlist
// (waitlist.py) and /public/stats (main.py).
import { d1Time } from "../watch/time";
import { type ApiCtx, validated } from "./ctx";
import { apiTime, feedOut, taskOut } from "./format";
import { HttpError, type Route } from "./http";
import { feedRows, WITH_EXECUTION, withExecution } from "./tasks";
import { emailStr, enumOf, int, model, nullable, str, uuid } from "./validate";

type Row = Record<string, unknown>;

const RL_10_IP = { binding: "RL_10", limit: "10 per 1 minute", key: "ip" } as const;
const RL_20_IP = { binding: "RL_20", limit: "20 per 1 minute", key: "ip" } as const;
const RL_5_IP = { binding: "RL_5", limit: "5 per 1 minute", key: "ip" } as const;
const notFound = () => new HttpError(404, "Task not found");

// PublicTask: a Task without user_id and with notifications scrubbed.
function publicTask(row: Row): Row {
  const { user_id: _, ...rest } = taskOut(row, { hideNotifications: true });
  return rest;
}

const PAGE = {
  offset: { check: int({ ge: 0 }), default: () => 0 },
  limit: { check: int({ ge: 1, le: 100 }), default: () => 20 },
  sort_by: { check: enumOf(["recent", "popular"], "literal_error"), default: () => "recent" },
};

async function listPublic(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { query } = await validated(c, params, { query: PAGE });
  // Postgres puts NULLs first in a DESC sort; SQLite, last unless told.
  const order = query.sort_by === "popular" ? "ORDER BY t.view_count DESC NULLS FIRST, t.created_at DESC NULLS FIRST" : "ORDER BY t.created_at DESC NULLS FIRST";
  const [{ results }, total] = await Promise.all([
    c.db.prepare(`${WITH_EXECUTION} WHERE t.is_public = 1 ${order} LIMIT ? OFFSET ?`).bind(query.limit, query.offset).all<Row>(),
    c.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE is_public = 1").first<number>("n"),
  ]);
  return { tasks: results.map(publicTask), total: total ?? 0, offset: query.offset, limit: query.limit };
}

async function publicFeed(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { query } = await validated(c, params, { query: { limit: { check: int({ ge: 1, le: 100 }), default: () => 50 } } });
  return (await feedRows(c, "t.is_public = 1", [], query.limit as number)).map((r) => {
    const { task_user_id: _, ...rest } = feedOut(r);
    return rest;
  });
}

async function publicTaskById(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { path } = await validated(c, params, { path: { task_id: uuid } });
  const row = await withExecution(c, path.task_id as string);
  if (!row || row.is_public !== 1) throw notFound();
  // Python buffers views in Redis and flushes them; D1 counts them directly.
  c.waitUntil(c.db.prepare("UPDATE tasks SET view_count = view_count + 1 WHERE id = ?").bind(path.task_id).run());
  return publicTask(row);
}

// --- RSS ----------------------------------------------------------------------

// ElementTree's escaping: text escapes & < >; attributes also " and newlines.
const xmlText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const xmlAttr = (s: string) => xmlText(s).replace(/"/g, "&quot;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;").replace(/\t/g, "&#09;");
// An element; ElementTree writes one with empty text as <tag />.
const el = (tag: string, text: string, attrs = "") => (text === "" ? `<${tag}${attrs} />` : `<${tag}${attrs}>${xmlText(text)}</${tag}>`);

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
// email.utils.format_datetime of a UTC time.
function rfc2822(ms: number): string {
  const d = new Date(ms);
  return `${DAYS[d.getUTCDay()]}, ${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

// datetime.isoformat() of a D1 time: +00:00, microseconds only when nonzero.
function pyIso(v: string): string {
  const micros = v.slice(20, 26);
  return `${v.slice(0, 19)}${micros === "000000" ? "" : `.${micros}`}+00:00`;
}

function jsonOr<T>(v: unknown, ok: (x: unknown) => boolean, fallback: T): T {
  try {
    const x = typeof v === "string" ? (JSON.parse(v) as unknown) : null;
    return ok(x) ? (x as T) : fallback;
  } catch {
    return fallback;
  }
}

async function taskRss(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { path } = await validated(c, params, { path: { task_id: uuid } });
  const taskId = path.task_id as string;
  const task = await c.db.prepare("SELECT id, name, condition_description, is_public FROM tasks WHERE id = ?").bind(taskId).first<Row>();
  if (!task || task.is_public !== 1) throw notFound();
  const { results } = await c.db
    .prepare(
      `SELECT id, completed_at, notification, result, grounding_sources FROM task_executions
       WHERE task_id = ? AND status = 'success' AND completed_at IS NOT NULL ORDER BY completed_at DESC LIMIT 50`,
    )
    .bind(taskId)
    .all<Row>();

  const link = `${c.frontendUrl}/tasks/${taskId}`;
  const self = new URL(`/tasks/${taskId}/rss`, c.req.url);
  self.protocol = "https:";
  const items = results.map((e) => {
    const result = jsonOr<Row>(e.result, (x) => typeof x === "object" && x !== null && !Array.isArray(x), {});
    const sources = jsonOr<Row[]>(e.grounding_sources, Array.isArray, []);
    const evidence = typeof result.evidence === "string" ? result.evidence : "";
    const notification = (e.notification as string | null) ?? "";
    // Python slices by code point.
    const points = Array.from(evidence);
    const title = notification || (evidence ? points.slice(0, 100).join("") + (points.length > 100 ? "..." : "") : `Execution ${pyIso(e.completed_at as string)}`);
    const parts: string[] = [];
    if (evidence) parts.push(evidence);
    if (sources.length > 0) {
      parts.push("\n\nSources:");
      for (const s of sources) {
        const url = typeof s?.url === "string" ? s.url : "";
        // source.get("title", url) in an f-string: a present null prints as None.
        const sourceTitle = s && "title" in s ? (s.title === null ? "None" : String(s.title)) : url;
        if (url.startsWith("https://") || url.startsWith("http://")) parts.push(`- ${sourceTitle}: ${url}`);
      }
    }
    return (
      "<item>" +
      el("title", title) +
      el("link", link) +
      el("guid", e.id as string, ' isPermaLink="false"') +
      el("pubDate", rfc2822(Date.parse(e.completed_at as string))) +
      el("description", parts.join("\n")) +
      (notification ? el("category", "Condition Met") : "") +
      "</item>"
    );
  });
  // Python's ElementTree output, but well-formed: it declares xmlns:atom twice
  // on <rss> (a duplicate attribute, rejected by XML parsers).
  const xml =
    "<?xml version='1.0' encoding='utf-8'?>\n" +
    '<rss xmlns:atom="http://www.w3.org/2005/Atom" version="2.0"><channel>' +
    el("title", `${task.name as string} - Torale Monitor`) +
    el("link", link) +
    el("description", `Monitoring results for: ${task.condition_description ?? "None"}`) +
    el("language", "en-us") +
    `<atom:link rel="self" type="application/rss+xml" href="${xmlAttr(self.toString())}" />` +
    items.join("") +
    "</channel></rss>";
  return new Response(xml, { headers: { "content-type": "application/rss+xml" } });
}

// --- Templates ----------------------------------------------------------------

// TaskTemplate, in its field order.
function templateOut(r: Row): Row {
  return {
    name: r.name,
    description: r.description,
    category: r.category,
    icon: r.icon ?? null,
    search_query: r.search_query,
    condition_description: r.condition_description,
    id: r.id,
    is_active: r.is_active === 1,
    created_at: apiTime(r.created_at),
    updated_at: apiTime(r.updated_at),
  };
}

// ORDER BY category, name: Postgres sorts by en_US collation, SQLite by
// bytes. The 8 production templates sort the same either way.
async function listTemplates(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { query } = await validated(c, params, { query: { category: { check: nullable(str), default: () => null } } });
  // An empty category is no filter, as Python's `if category:`.
  const stmt = query.category
    ? c.db.prepare("SELECT * FROM task_templates WHERE is_active = 1 AND category = ? ORDER BY category, name").bind(query.category)
    : c.db.prepare("SELECT * FROM task_templates WHERE is_active = 1 ORDER BY category, name");
  return (await stmt.all<Row>()).results.map(templateOut);
}

async function getTemplate(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { path } = await validated(c, params, { path: { template_id: uuid } });
  const row = await c.db.prepare("SELECT * FROM task_templates WHERE id = ? AND is_active = 1").bind(path.template_id).first<Row>();
  if (!row) throw new HttpError(404, "Template not found");
  return templateOut(row);
}

// --- Waitlist and stats ---------------------------------------------------------

async function joinWaitlist(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { body } = await validated(c, params, { body: model({ email: { check: emailStr } }) });
  const email = (body.email as string).toLowerCase();
  try {
    await c.db.prepare("INSERT INTO waitlist (id, email, created_at, status) VALUES (?, ?, ?, 'pending')").bind(crypto.randomUUID(), email, d1Time(c.now())).run();
  } catch (e) {
    if (String(e).includes("UNIQUE constraint failed")) throw new HttpError(409, "This email is already on the waitlist.");
    throw e;
  }
  const position = await c.db
    .prepare("SELECT COUNT(*) + 1 AS n FROM waitlist WHERE status = 'pending' AND created_at < (SELECT created_at FROM waitlist WHERE email = ?)")
    .bind(email)
    .first<number>("n");
  return { message: "You've been added to the waitlist! We'll notify you when a spot opens up.", position };
}

async function stats(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  await validated(c, params, {});
  const current = (await c.db.prepare("SELECT COUNT(*) AS n FROM users WHERE is_active = 1").first<number>("n")) ?? 0;
  return { capacity: { max_users: c.maxUsers, current_users: current, available_slots: Math.max(0, c.maxUsers - current) } };
}

export const waitlistRoutes: Route<ApiCtx>[] = [
  { method: "POST", path: "/public/waitlist", auth: "none", rateLimit: RL_5_IP, status: 200, raises: [409], handle: joinWaitlist },
];

export const rssRoutes: Route<ApiCtx>[] = [
  { method: "GET", path: "/tasks/{task_id}/rss", auth: "none", rateLimit: RL_10_IP, status: 200, raises: [404], handle: taskRss },
];

export const templateRoutes: Route<ApiCtx>[] = [
  { method: "GET", path: "/api/v1/templates/", auth: "none", status: 200, raises: [], handle: listTemplates },
  { method: "GET", path: "/api/v1/templates/{template_id}", auth: "none", status: 200, raises: [404], handle: getTemplate },
];

export const publicTaskRoutes: Route<ApiCtx>[] = [
  { method: "GET", path: "/api/v1/public/tasks", auth: "none", rateLimit: RL_10_IP, status: 200, raises: [], handle: listPublic },
  { method: "GET", path: "/api/v1/public/feed", auth: "none", rateLimit: RL_10_IP, status: 200, raises: [], handle: publicFeed },
  { method: "GET", path: "/api/v1/public/tasks/id/{task_id}", auth: "none", rateLimit: RL_20_IP, status: 200, raises: [404], handle: publicTaskById },
];

export const statsRoutes: Route<ApiCtx>[] = [{ method: "GET", path: "/public/stats", auth: "none", status: 200, raises: [], handle: stats }];

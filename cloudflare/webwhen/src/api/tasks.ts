// /api/v1/tasks: api/routers/tasks.py and tasks/service.py over D1. The Watch
// agent is the scheduler: activating a watch seeds it, pausing, completing or
// deleting stops it.
import { d1Time } from "../watch/time";
import type { User } from "./auth";
import { executionOut, feedOut, taskOut } from "./format";
import { HttpError, type Route } from "./http";
import { bool, dict, dictOf, enumOf, type Field, int, listOf, model, nullable, parse, type Parsed, type Spec, str, uuid } from "./validate";

export interface Schedule {
  // Arm the watch's next run (WatchAgent.seed); the time it is armed for.
  seed(taskId: string, nextRun: string): Promise<number | void>;
  // Disarm it (WatchAgent.stop). A pause keeps a manual run still to come.
  stop(taskId: string, keepManualRun?: boolean): Promise<void>;
  // Run it now (WatchAgent.runNow): the new pending execution, or null when a
  // run is already open (without force) or a turn is running (with force).
  runNow(taskId: string, force: boolean): Promise<{ executionId: string; startedAtMs: number } | null>;
}

const ALREADY_RUNNING = "Task is already running or pending. Use force=true to override.";
// Force cannot preempt a turn running in the watch's object (Python would
// start a second run beside it).
const TURN_RUNNING = "Task is running now. Try again when this run finishes.";

export interface TaskCtx {
  req: Request;
  db: D1Database;
  user: User | null;
  schedule: Schedule;
  maxActiveTasks: number;
  now(): number;
  waitUntil(p: Promise<unknown>): void;
  // The route's rate limit. slowapi's decorator checks it inside the
  // endpoint, so after auth and validation: validated() calls it.
  rateLimit(): Promise<void>;
}

// Validate the request, then apply the route's rate limit.
async function validated(c: TaskCtx, params: Record<string, string>, spec: Spec): Promise<Parsed> {
  const parsed = await parse(c.req, params, spec);
  await c.rateLimit();
  return parsed;
}

const STATES = ["active", "paused", "completed"] as const;
type State = (typeof STATES)[number];
const VALID_TRANSITIONS = new Set(["paused>active", "active>paused", "active>completed", "completed>active"]);
// Run now is the next change; until then a create that asks for it says so.
const notFound = () => new HttpError(404, "Task not found");

// NotificationConfig. A create stores it with its defaults (model_dump());
// an update stores only the fields sent (model_dump(exclude_unset=True)
// reaches nested models).
const notificationFields = {
  type: { check: enumOf(["email", "webhook"], "literal_error") },
  address: { check: nullable(str), default: () => null },
  template: { check: nullable(str), default: () => null },
  url: { check: nullable(str), default: () => null },
  method: { check: str, default: () => "POST" },
  headers: { check: nullable(dictOf(str)), default: () => null },
} satisfies Record<string, Field>;
const NotificationConfig = model(notificationFields);
const NotificationConfigSent = model(
  Object.fromEntries(Object.entries(notificationFields).map(([k, f]) => [k, k === "type" ? f : { check: f.check, optional: true as const }])),
);

const TaskCreate = model({
  name: { check: str, default: () => "New Monitor" },
  state: { check: enumOf(STATES), default: () => "active" },
  search_query: { check: str },
  condition_description: { check: nullable(str), default: () => null },
  notifications: { check: listOf(NotificationConfig), default: () => [] },
  attached_connector_slugs: { check: listOf(str), default: () => [] },
  run_immediately: { check: bool, default: () => false },
  context: { check: nullable(dict), default: () => null },
});

// exclude_unset: an absent field is left out.
const opt = (check: Field["check"]): Field => ({ check, optional: true });
const TaskUpdate = model({
  name: opt(nullable(str)),
  state: opt(nullable(enumOf(STATES))),
  search_query: opt(nullable(str)),
  condition_description: opt(nullable(str)),
  notifications: opt(nullable(listOf(NotificationConfigSent))),
  context: opt(nullable(dict)),
  attached_connector_slugs: opt(nullable(listOf(str))),
});

const TASK_ID = { task_id: uuid };

// email-validator's syntax check, approximately: one @, a dotted domain.
const EMAIL = /^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$/;

// tasks/notifications.py prepare_notifications.
function prepareNotifications(list: Record<string, unknown>[], oldWebhookUrl: string | null) {
  for (const n of list) {
    if (n.type === "email") {
      if (!n.address) throw new HttpError(400, "Invalid notification: Email address required");
      if (!EMAIL.test(n.address as string)) throw new HttpError(400, "Invalid notification: Invalid email format: value is not a valid email address");
    } else {
      if (!n.url) throw new HttpError(400, "Invalid notification: Webhook URL required");
      if (!(n.url as string).startsWith("https://")) throw new HttpError(400, "Invalid notification: Webhook URL must use HTTPS");
    }
  }
  const types = list.map((n) => n.type);
  if (new Set(types).size !== types.length) {
    throw new HttpError(400, "Multiple notifications of the same type are not supported. Please provide at most one email and one webhook notification.");
  }
  const email = list.find((n) => n.type === "email");
  const hook = list.find((n) => n.type === "webhook");
  const webhookUrl = (hook?.url as string | undefined) ?? null;
  return {
    notifications: list,
    channels: types.length > 0 ? types : ["email"],
    email: (email?.address as string | undefined) ?? null,
    webhookUrl,
    // A new secret when the hook is new or its URL changed.
    webhookSecret: hook && (oldWebhookUrl === null || oldWebhookUrl !== webhookUrl) ? tokenUrlsafe(32) : null,
  };
}

// secrets.token_urlsafe(n).
function tokenUrlsafe(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const WITH_EXECUTION = `SELECT t.*, e.id AS exec_id, e.notification AS exec_notification, e.started_at AS exec_started_at,
  e.completed_at AS exec_completed_at, e.status AS exec_status, e.result AS exec_result, e.grounding_sources AS exec_grounding_sources
  FROM tasks t LEFT JOIN task_executions e ON t.last_execution_id = e.id`;

type Row = Record<string, unknown>;
const user = (c: TaskCtx) => c.user!;
const withExecution = (c: TaskCtx, taskId: string) => c.db.prepare(`${WITH_EXECUTION} WHERE t.id = ?`).bind(taskId).first<Row>();
const owned = (c: TaskCtx, taskId: string) => c.db.prepare("SELECT * FROM tasks WHERE id = ? AND user_id = ?").bind(taskId, user(c).id).first<Row>();

async function accessible(c: TaskCtx, taskId: string): Promise<boolean> {
  const row = await c.db.prepare("SELECT user_id, is_public FROM tasks WHERE id = ?").bind(taskId).first<Row>();
  if (!row) throw notFound();
  const isOwner = row.user_id === user(c).id;
  if (!isOwner && row.is_public !== 1) throw notFound();
  return isOwner;
}

async function createTask(c: TaskCtx, params: Record<string, string>): Promise<unknown> {
  const { body } = await validated(c, params, { body: TaskCreate });
  const u = user(c);
  if (body.state === "active") {
    const n = await c.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND state = 'active'").bind(u.id).first<number>("n");
    if ((n ?? 0) >= c.maxActiveTasks) {
      throw new HttpError(429, `Maximum of ${c.maxActiveTasks} active tasks reached. Complete or pause existing tasks first.`);
    }
  }
  const p = prepareNotifications(body.notifications as Row[], null);
  const nextRun = d1Time(c.now() + 60_000);
  const row = await c.db
    .prepare(
      `INSERT INTO tasks (user_id, name, state, next_run, search_query, condition_description, notifications, notification_channels,
         notification_email, webhook_url, webhook_secret, context, attached_connector_slugs)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .bind(
      u.id,
      body.name,
      body.state,
      nextRun,
      body.search_query,
      (body.condition_description as string | null) || body.search_query,
      JSON.stringify(p.notifications),
      JSON.stringify(p.channels),
      p.email,
      p.webhookUrl,
      p.webhookSecret,
      body.context === null ? null : JSON.stringify(body.context),
      JSON.stringify(body.attached_connector_slugs),
    )
    .first<Row>();
  if (!row) throw new HttpError(400, "Failed to create task");
  const taskId = row.id as string;
  if (body.state === "active") {
    try {
      await c.schedule.seed(taskId, nextRun);
    } catch (e) {
      console.error(JSON.stringify({ event: "api_task_schedule_failed", taskId, error: String(e).slice(0, 300) }));
      await c.db.prepare("DELETE FROM tasks WHERE id = ?").bind(taskId).run();
      throw new HttpError(500, `Failed to create schedule: ${errorText(e)}`);
    }
  }
  // As Python: a failed start is reported on the task, never fails the create.
  // Its 409 surfaces as str(HTTPException): "409: <detail>".
  let immediateExecutionError: string | null = null;
  if (body.run_immediately) {
    try {
      if ((await c.schedule.runNow(taskId, false)) === null) immediateExecutionError = `409: ${ALREADY_RUNNING}`;
    } catch (e) {
      console.error(JSON.stringify({ event: "api_run_now_failed", taskId, error: String(e).slice(0, 300) }));
      immediateExecutionError = errorText(e);
    }
  }
  return taskOut(row, { immediateExecutionError });
}

// Run now. Force: a run left open (cut off) is cancelled, as Python's Run Now.
async function executeTask(c: TaskCtx, params: Record<string, string>): Promise<unknown> {
  const { path } = await validated(c, params, { path: TASK_ID });
  const taskId = path.task_id as string;
  if (!(await owned(c, taskId))) throw notFound();
  const started = await c.schedule.runNow(taskId, true);
  if (started === null) throw new HttpError(409, TURN_RUNNING);
  // The row as inserted (Python's INSERT ... RETURNING): the run may already
  // have moved it on.
  const at = d1Time(started.startedAtMs);
  return executionOut({ id: started.executionId, task_id: taskId, status: "pending", started_at: at, completed_at: null, result: null, error_message: null, created_at: at });
}

async function listTasks(c: TaskCtx, params: Record<string, string>): Promise<unknown> {
  const { query } = await validated(c, params, { query: { state: { check: enumOf(STATES), default: () => null } } });
  const where = query.state ? "WHERE t.user_id = ? AND t.state = ?" : "WHERE t.user_id = ?";
  const binds = query.state ? [user(c).id, query.state] : [user(c).id];
  const { results } = await c.db.prepare(`${WITH_EXECUTION} ${where} ORDER BY t.created_at DESC`).bind(...binds).all<Row>();
  return results.map((r) => taskOut(r));
}

async function feed(c: TaskCtx, params: Record<string, string>): Promise<unknown> {
  const { query } = await validated(c, params, { query: { limit: { check: int({ ge: 1, le: 100 }), default: () => 50 } } });
  const { results } = await c.db
    .prepare(
      `SELECT e.id, e.task_id, e.status, e.result, e.notification, e.grounding_sources, e.error_message,
         e.started_at, e.completed_at, e.created_at, t.name AS task_name, t.search_query AS task_search_query,
         t.is_public AS task_is_public, t.user_id AS task_user_id
       FROM task_executions e JOIN tasks t ON e.task_id = t.id
       WHERE t.user_id = ? AND e.status = 'success' AND e.notification IS NOT NULL
       ORDER BY e.started_at DESC LIMIT ?`,
    )
    .bind(user(c).id, query.limit)
    .all<Row>();
  return results.map(feedOut);
}

async function getTask(c: TaskCtx, params: Record<string, string>): Promise<unknown> {
  const { path } = await validated(c, params, { path: TASK_ID });
  const taskId = path.task_id as string;
  const row = await withExecution(c, taskId);
  if (!row) throw notFound();
  const isOwner = row.user_id === user(c).id;
  if (!isOwner && row.is_public !== 1) throw notFound();
  if (!isOwner) {
    c.waitUntil(c.db.prepare("UPDATE tasks SET view_count = view_count + 1 WHERE id = ?").bind(taskId).run());
    return taskOut(row, { hideNotifications: true });
  }
  return taskOut(row);
}

async function setVisibility(c: TaskCtx, params: Record<string, string>): Promise<unknown> {
  const { path, body } = await validated(c, params, { path: TASK_ID, body: model({ is_public: { check: bool } }) });
  const row = await c.db
    .prepare("UPDATE tasks SET is_public = ? WHERE id = ? AND user_id = ? RETURNING id")
    .bind(body.is_public ? 1 : 0, path.task_id, user(c).id)
    .first();
  if (!row) throw notFound();
  return { is_public: body.is_public };
}

async function forkTask(c: TaskCtx, params: Record<string, string>): Promise<unknown> {
  const { path, body } = await validated(c, params, { path: TASK_ID, body: model({ name: { check: nullable(str), default: () => null } }) });
  const taskId = path.task_id as string;
  const source = await c.db.prepare("SELECT * FROM tasks WHERE id = ?").bind(taskId).first<Row>();
  if (!source) throw notFound();
  const isOwner = source.user_id === user(c).id;
  if (!isOwner && source.is_public !== 1) throw notFound();
  const notificationValues = isOwner
    ? [source.notifications, source.notification_channels, source.notification_email, source.webhook_url, source.webhook_secret]
    : ["[]", "[]", null, null, null];
  const requested = body.name as string | null;
  const base = requested || `${source.name} (Copy)`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const name = requested || attempt === 0 ? base : `${source.name} (Copy ${attempt + 1})`;
    const insert = c.db
      .prepare(
        `INSERT INTO tasks (user_id, name, state, search_query, condition_description, notifications, notification_channels,
           notification_email, webhook_url, webhook_secret, forked_from_task_id, is_public)
         VALUES (?, ?, 'paused', ?, ?, ?, ?, ?, ?, ?, ?, 0) RETURNING *`,
      )
      .bind(user(c).id, name, source.search_query, source.condition_description, ...notificationValues, taskId);
    try {
      // One transaction: the subscriber count moves only with the copy.
      const results = isOwner
        ? await c.db.batch([insert])
        : await c.db.batch([c.db.prepare("UPDATE tasks SET subscriber_count = subscriber_count + 1 WHERE id = ?").bind(taskId), insert]);
      const row = results.at(-1)?.results[0] as Row | undefined;
      if (!row) throw new HttpError(400, "Failed to fork task");
      return taskOut(row);
    } catch (e) {
      if (!/UNIQUE constraint failed/i.test(String(e))) throw e;
      if (attempt === 2) throw new HttpError(409, "Failed to generate unique task name after multiple attempts. Please provide a custom name.");
    }
  }
  throw new HttpError(400, "Failed to fork task");
}

async function updateTask(c: TaskCtx, params: Record<string, string>): Promise<unknown> {
  const { path, body } = await validated(c, params, { path: TASK_ID, body: TaskUpdate });
  const taskId = path.task_id as string;
  const existing = await owned(c, taskId);
  if (!existing) throw notFound();
  if (Object.keys(body).length === 0) return taskOut(existing);

  const fields: Row = { ...body };
  if ("notifications" in fields) {
    // As Python: an explicit null is not a list, and fails.
    const p = prepareNotifications(fields.notifications as Row[], (existing.webhook_url as string | null) ?? null);
    Object.assign(fields, { notifications: p.notifications, notification_channels: p.channels, notification_email: p.email, webhook_url: p.webhookUrl });
    if (p.webhookSecret !== null) fields.webhook_secret = p.webhookSecret;
  }
  const state = fields.state as State | null | undefined;
  delete fields.state;
  const columns = Object.keys(fields);
  const stored = (k: string, v: unknown) => (["notifications", "notification_channels", "context", "attached_connector_slugs"].includes(k) && v !== null ? JSON.stringify(v) : v);
  let row: Row | null;
  if (columns.length > 0) {
    row = await c.db
      .prepare(`UPDATE tasks SET ${columns.map((k) => `${k} = ?`).join(", ")} WHERE id = ? AND user_id = ? RETURNING *`)
      .bind(...columns.map((k) => stored(k, fields[k])), taskId, user(c).id)
      .first<Row>();
  } else {
    row = await owned(c, taskId);
  }
  if (!row) throw new HttpError(400, "Failed to update task");

  // An explicit null state is no state change, as Python's `is not None`.
  if (state != null && state !== existing.state) {
    try {
      await transition(c, taskId, existing.state as State, state);
    } catch (e) {
      // Put the fields and the state back, as the Python rollback does.
      const back = ["state", ...columns];
      await c.db
        .prepare(`UPDATE tasks SET ${back.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
        .bind(...back.map((k) => existing[k] ?? null), taskId)
        .run();
      if (e instanceof HttpError) throw e;
      throw new HttpError(500, `Failed to change task state: ${errorText(e)}. Task update rolled back.`);
    }
  }
  const fresh = await withExecution(c, taskId);
  if (!fresh) throw notFound();
  return taskOut(fresh);
}

// TaskService.transition: validate, move the state (only from the state read),
// then arm or disarm the watch; a schedule failure puts the state back.
async function transition(c: TaskCtx, taskId: string, from: State, to: State): Promise<void> {
  if (!VALID_TRANSITIONS.has(`${from}>${to}`)) {
    throw new HttpError(400, `Invalid state transition: Cannot transition from ${from} to ${to}`);
  }
  const now = d1Time(c.now());
  const moved = await c.db
    .prepare("UPDATE tasks SET state = ?, state_changed_at = ?, updated_at = ? WHERE id = ? AND state = ? RETURNING id")
    .bind(to, now, now, taskId, from)
    .first();
  if (!moved) {
    throw new HttpError(400, `Invalid state transition: Task ${taskId} state changed concurrently. Expected ${from} but was different.`);
  }
  try {
    if (to === "active") {
      const nextRun = d1Time(c.now() + 60_000);
      // A manual run still to come keeps its time; the run schedules after it.
      const at = await c.schedule.seed(taskId, nextRun);
      await c.db.prepare("UPDATE tasks SET next_run = ? WHERE id = ?").bind(typeof at === "number" ? d1Time(at) : nextRun, taskId).run();
    } else {
      await c.schedule.stop(taskId, true);
    }
  } catch (e) {
    await c.db.prepare("UPDATE tasks SET state = ?, state_changed_at = ?, updated_at = ? WHERE id = ?").bind(from, now, now, taskId).run();
    throw e;
  }
}

async function deleteTask(c: TaskCtx, params: Record<string, string>): Promise<unknown> {
  const { path } = await validated(c, params, { path: TASK_ID });
  const taskId = path.task_id as string;
  const row = await c.db.prepare("DELETE FROM tasks WHERE id = ? AND user_id = ? RETURNING id").bind(taskId, user(c).id).first();
  if (!row) throw notFound();
  try {
    await c.schedule.stop(taskId);
  } catch (e) {
    // The row is gone; a wake that still fires finds no task and does nothing.
    console.error(JSON.stringify({ event: "api_task_stop_failed", taskId, error: String(e).slice(0, 300) }));
  }
  return null;
}

async function executions(c: TaskCtx, params: Record<string, string>, notificationsOnly: boolean): Promise<unknown> {
  const { path, query } = await validated(c, params, { path: TASK_ID, query: { limit: { check: int(), default: () => 100 } } });
  const isOwner = await accessible(c, path.task_id as string);
  // Postgres refuses a negative LIMIT (a 500); SQLite would return every row.
  if ((query.limit as number) < 0) throw new Error("LIMIT must not be negative");
  const { results } = await c.db
    .prepare(
      `SELECT id, task_id, status, started_at, completed_at, result, error_message, notification, grounding_sources, created_at
       FROM task_executions WHERE task_id = ?${notificationsOnly ? " AND notification IS NOT NULL" : ""}
       ORDER BY started_at DESC LIMIT ?`,
    )
    .bind(path.task_id, query.limit)
    .all<Row>();
  return results.map((r) => {
    const out = executionOut(r);
    if (!isOwner) out.error_message = null;
    return out;
  });
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const T = "/api/v1/tasks";
const TASK_RATE = { binding: "RL_10", limit: "10 per 1 minute", key: "user_or_ip" } as const;

// In tasks.py's order: GET /feed is matched before GET /{task_id}.
export const taskRoutes: Route<TaskCtx>[] = [
  { method: "POST", path: `${T}/`, auth: "user", rateLimit: TASK_RATE, status: 200, raises: [400, 409, 429, 500], handle: createTask },
  { method: "GET", path: `${T}/`, auth: "user", status: 200, raises: [], handle: listTasks },
  { method: "GET", path: `${T}/feed`, auth: "user", status: 200, raises: [], handle: feed },
  { method: "GET", path: `${T}/{task_id}`, auth: "user", status: 200, raises: [404], handle: getTask },
  { method: "PATCH", path: `${T}/{task_id}/visibility`, auth: "user", status: 200, raises: [404], handle: setVisibility },
  { method: "POST", path: `${T}/{task_id}/fork`, auth: "user", status: 200, raises: [400, 404, 409], handle: forkTask },
  { method: "PUT", path: `${T}/{task_id}`, auth: "user", status: 200, raises: [400, 404, 500], handle: updateTask },
  { method: "DELETE", path: `${T}/{task_id}`, auth: "user", status: 204, raises: [404], handle: deleteTask },
  { method: "POST", path: `${T}/{task_id}/execute`, auth: "user", status: 200, raises: [400, 404, 409], handle: executeTask },
  { method: "GET", path: `${T}/{task_id}/executions`, auth: "user", status: 200, raises: [], handle: (c, p) => executions(c, p, false) },
  { method: "GET", path: `${T}/{task_id}/notifications`, auth: "user", status: 200, raises: [], handle: (c, p) => executions(c, p, true) },
];

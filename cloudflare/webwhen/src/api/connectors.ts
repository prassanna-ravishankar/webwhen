// /api/v1/connectors: api/routers/connectors.py over D1 and the Composio
// client. Only ComposioClientError is caught where Python catches it; any
// other Composio failure is a 500, as it escapes the Python routers too.
import { ComposioClientError, type Connection, type ConnectionStatus } from "../connectors/composio";
import { getToolkit, TOOLKITS } from "../connectors/registry";
import { d1Time } from "../watch/time";
import { type ApiCtx, caller, validated } from "./ctx";
import { apiTime } from "./format";
import { HttpError, type Route } from "./http";
import { nullable, str, uuid } from "./validate";

type Row = Record<string, unknown>;
const C = "/api/v1/connectors";

interface Local {
  toolkit_slug: string;
  connected_account_id: string | null;
  status: ConnectionStatus;
  status_reason: string | null;
  connected_at: string | null;
  last_used_at: string | null;
}

const COLS = "toolkit_slug, connected_account_id, status, status_reason, connected_at, last_used_at";
const REPAIRABLE: ConnectionStatus[] = ["INITIATED", "INITIALIZING", "EXPIRED", "FAILED", "INACTIVE"];

async function available(): Promise<unknown> {
  return TOOLKITS.map((t) => ({ slug: t.slug, display_name: t.displayName, description: t.description }));
}

async function listConnections(c: ApiCtx): Promise<unknown> {
  const user = caller(c);
  const rows = (await c.db.prepare(`SELECT ${COLS} FROM user_connectors WHERE user_id = ?`).bind(user.id).all<Local>()).results;
  const local = new Map(rows.map((r) => [r.toolkit_slug, r]));

  let remote: Connection[] = [];
  try {
    remote = await c.composio.listConnections(user.id);
  } catch (e) {
    if (!(e instanceof ComposioClientError)) throw e;
    console.warn(`Composio list_user_connections failed: ${e.message}`);
  }
  // Keyed by connected account id: Composio can list a stale INITIATED
  // connection beside a fresh ACTIVE one for the same toolkit.
  const byCa = new Map(remote.map((r) => [r.connectedAccountId, r]));
  const remoteFor = (l: Local | undefined) => (l?.connected_account_id ? byCa.get(l.connected_account_id) : undefined);

  // Best-effort reconcile: a local row Composio says is ACTIVE becomes
  // ACTIVE, connected now; a failed write leaves the cached rows.
  const flip = [...local.values()].filter((l) => REPAIRABLE.includes(l.status) && remoteFor(l)?.status === "ACTIVE");
  if (flip.length) {
    try {
      const now = d1Time(c.now());
      const pairs = flip.map(() => "(?, ?)").join(", ");
      const updated = (
        await c.db
          .prepare(
            `UPDATE user_connectors SET status = 'ACTIVE', status_reason = NULL, connected_at = ?, updated_at = ?
             WHERE user_id = ? AND (toolkit_slug, connected_account_id) IN (VALUES ${pairs}) RETURNING ${COLS}`,
          )
          .bind(now, now, user.id, ...flip.flatMap((l) => [l.toolkit_slug, l.connected_account_id]))
          .all<Local>()
      ).results;
      for (const r of updated) if (local.has(r.toolkit_slug)) local.set(r.toolkit_slug, r);
    } catch (e) {
      console.warn(`Connector reconcile write-back failed; continuing with cached state: ${(e as Error).message}`);
    }
  }

  const out: Row[] = [];
  for (const tk of TOOLKITS) {
    const l = local.get(tk.slug);
    const r = remoteFor(l);
    if (!l && !r) continue;
    out.push({
      toolkit_slug: tk.slug,
      display_name: tk.displayName,
      status: r ? r.status : (l?.status ?? null),
      status_reason: r && r.statusReason ? r.statusReason : (l?.status_reason ?? null),
      connected_at: l ? apiTime(l.connected_at) : null,
      last_used_at: l ? apiTime(l.last_used_at) : null,
    });
  }
  return out;
}

async function connect(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const slug = params.toolkit_slug;
  if (!getToolkit(slug)) throw new HttpError(404, `Unknown toolkit: ${slug}`);
  const user = caller(c);
  let init;
  try {
    init = await c.composio.initiate(user.id, slug, `${c.apiUrl.replace(/\/+$/, "")}/api/v1/connectors/callback?user_id=${pyQuote(user.id)}`);
  } catch (e) {
    if (!(e instanceof ComposioClientError)) throw e;
    console.error(`initiate_connection failed: ${e.message}`);
    throw new HttpError(502, "Connection service unavailable");
  }
  const now = d1Time(c.now());
  await c.db
    .prepare(
      `INSERT INTO user_connectors (user_id, toolkit_slug, connected_account_id, status) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, toolkit_slug) DO UPDATE SET connected_account_id = excluded.connected_account_id,
         status = excluded.status, status_reason = NULL, updated_at = ?`,
    )
    .bind(user.id, slug, init.connectedAccountId, init.status, now)
    .run();
  // ACTIVE without a redirect: already connected. Anything else without one
  // is an integration failure.
  if (!init.redirectUrl && init.status !== "ACTIVE") throw new HttpError(502, "Composio returned no redirect URL");
  return { redirect_url: init.redirectUrl };
}

async function disconnect(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const user = caller(c);
  const slug = params.toolkit_slug;
  const row = await c.db.prepare("SELECT connected_account_id FROM user_connectors WHERE user_id = ? AND toolkit_slug = ?").bind(user.id, slug).first<Row>();
  if (!row) throw new HttpError(404, "Not connected");
  if (row.connected_account_id) {
    try {
      await c.composio.deleteConnection(row.connected_account_id as string);
    } catch (e) {
      if (!(e instanceof ComposioClientError)) throw e;
      console.warn(`delete_connection failed (continuing with local delete): ${e.message}`);
    }
  }
  await c.db.prepare("DELETE FROM user_connectors WHERE user_id = ? AND toolkit_slug = ?").bind(user.id, slug).run();
  return null;
}

// urllib.parse.quote with its default safe "/".
function pyQuote(s: string): string {
  return [...new TextEncoder().encode(s)].map((b) => (/[A-Za-z0-9_.\-~/]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`)).join("");
}

const PAGE = (statusClass: string, border: string, title: string, body: string) => `<!doctype html>
<html lang="en-US">
<head>
<meta charset="utf-8">
<title>Connection complete</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; background: #fafafa;
         color: #18181b; display: grid; place-items: center; min-height: 100vh;
         margin: 0; }
  .panel { max-width: 420px; padding: 2rem; border: 2px solid #18181b;
           background: white; }
  h1 { font-size: 1.25rem; margin: 0 0 0.5rem; }
  p { margin: 0; color: #52525b; font-size: 0.9rem; }
  .status-${statusClass} { border-color: ${border}; }
</style>
</head>
<body>
  <div class="panel status-${statusClass}">
    <h1>${title}</h1>
    <p>${body}</p>
  </div>
</body>
</html>`;
export const CALLBACK_FAILED = PAGE("failed", "#ef4444", "Connection failed", "Something went wrong. Close this tab and try again from webwhen.");
export const CALLBACK_SUCCESS = PAGE("success", "#10b981", "Connection complete", "You can close this tab and return to webwhen.");
const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

// Composio redirects here after auth. Unauthenticated: it only completes a
// row that the authenticated /connect created for this user, toolkit and
// connected account, in INITIATED or INITIALIZING; a refresh after success
// shows success again.
async function callback(c: ApiCtx, params: Record<string, string>): Promise<unknown> {
  const { query } = await validated(c, params, {
    query: {
      user_id: { check: uuid },
      status: { check: str },
      connectedAccountId: { check: nullable(str), default: () => null },
      appName: { check: nullable(str), default: () => null },
    },
  });
  const userId = query.user_id as string;
  const appName = query.appName as string | null;
  const ca = query.connectedAccountId as string | null;
  if (!appName || !ca) {
    console.warn("connector callback missing required params; skipping DB update");
    return html(CALLBACK_FAILED);
  }
  const slug = appName.toLowerCase();
  const row = await c.db.prepare("SELECT status FROM user_connectors WHERE user_id = ? AND toolkit_slug = ? AND connected_account_id = ?").bind(userId, slug, ca).first<Row>();
  const current = (row?.status as string | undefined) ?? null;
  if (current === "ACTIVE") return html(CALLBACK_SUCCESS);
  if (current !== "INITIATED" && current !== "INITIALIZING") {
    console.warn(`connector callback rejected: no INITIATED/INITIALIZING row (status=${current})`);
    return html(CALLBACK_FAILED);
  }
  const now = d1Time(c.now());
  if ((query.status as string).toLowerCase() === "success") {
    await c.db
      .prepare("UPDATE user_connectors SET status = 'ACTIVE', status_reason = NULL, connected_at = ?, updated_at = ? WHERE user_id = ? AND toolkit_slug = ? AND connected_account_id = ?")
      .bind(now, now, userId, slug, ca)
      .run();
    return html(CALLBACK_SUCCESS);
  }
  await c.db
    .prepare("UPDATE user_connectors SET status = 'FAILED', status_reason = ?, updated_at = ? WHERE user_id = ? AND toolkit_slug = ? AND connected_account_id = ?")
    .bind(`callback_status=${query.status as string}`, now, userId, slug, ca)
    .run();
  return html(CALLBACK_FAILED);
}

export const connectorRoutes: Route<ApiCtx>[] = [
  { method: "GET", path: `${C}/available`, auth: "user", status: 200, raises: [], handle: () => available() },
  { method: "GET", path: C, auth: "user", status: 200, raises: [], handle: (c) => listConnections(c) },
  { method: "POST", path: `${C}/{toolkit_slug}/connect`, auth: "user", status: 200, raises: [404, 502], handle: connect },
  { method: "DELETE", path: `${C}/{toolkit_slug}`, auth: "user", status: 204, raises: [404], handle: disconnect },
  { method: "GET", path: `${C}/callback`, auth: "none", status: 200, raises: [], responseClass: "HTMLResponse", handle: callback },
];

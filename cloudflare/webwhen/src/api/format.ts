// D1 rows to the JSON the FastAPI response models produce (api/utils/
// task_parsers.py, then Pydantic): booleans from 0/1, JSON columns parsed,
// timestamps in Pydantic's form, and only the model's fields, in its order.

type Row = Record<string, unknown>;

// Pydantic writes a UTC datetime as ...T..:..:..Z, with microseconds only
// when they are not zero. D1 holds ...T..:..:...ffffffZ.
export function apiTime(v: unknown): string | null {
  if (typeof v !== "string") return null;
  return v.replace(/\.000000Z$/, "Z");
}

function parseJson(v: unknown): unknown {
  if (typeof v !== "string") return v ?? null;
  return v === "" ? null : JSON.parse(v);
}

// parse_task_row: an unparsable last_known_state is kept as its evidence.
function knownState(v: unknown): unknown {
  if (typeof v !== "string") return v ?? null;
  const raw = v.trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return { evidence: raw };
  }
}

// _enrich_result_for_frontend.
function enrich(result: unknown): unknown {
  if (typeof result === "object" && result !== null && !Array.isArray(result) && !("metadata" in result)) {
    const r = result as Row;
    r.metadata = { changed: r.notification !== undefined && r.notification !== null, current_state: null };
  }
  return result;
}

// NotificationConfig, with its defaults.
function notification(n: Row): Row {
  return { type: n.type, address: n.address ?? null, template: n.template ?? null, url: n.url ?? null, method: n.method ?? "POST", headers: n.headers ?? null };
}

// TaskExecution.
export function executionOut(row: Row): Row {
  return {
    task_id: row.task_id,
    status: row.status,
    result: enrich(parseJson(row.result)),
    error_message: row.error_message ?? null,
    notification: row.notification ?? null,
    grounding_sources: parseJson(row.grounding_sources),
    id: row.id,
    started_at: apiTime(row.started_at),
    completed_at: apiTime(row.completed_at),
    created_at: apiTime(row.created_at),
  };
}

// FeedExecution: a TaskExecution with its task's metadata.
export function feedOut(row: Row): Row {
  return {
    ...executionOut(row),
    task_name: row.task_name,
    task_search_query: row.task_search_query ?? null,
    task_is_public: row.task_is_public === 1,
    task_user_id: row.task_user_id,
  };
}

// Task. A row from the latest-execution join (exec_* columns) embeds it.
export function taskOut(row: Row, extra: { immediateExecutionError?: string | null; hideNotifications?: boolean } = {}): Row {
  const lastExecution =
    row.exec_id != null
      ? executionOut({
          id: row.exec_id,
          task_id: row.id,
          notification: row.exec_notification,
          started_at: row.exec_started_at,
          completed_at: row.exec_completed_at,
          status: row.exec_status,
          result: row.exec_result,
          grounding_sources: row.exec_grounding_sources,
        })
      : null;
  return {
    name: row.name,
    state: row.state,
    search_query: row.search_query ?? null,
    condition_description: row.condition_description ?? null,
    notifications: extra.hideNotifications ? [] : (parseJson(row.notifications) as Row[] | null ?? []).map(notification),
    attached_connector_slugs: parseJson(row.attached_connector_slugs) ?? [],
    id: row.id,
    user_id: row.user_id,
    created_at: apiTime(row.created_at),
    updated_at: apiTime(row.updated_at),
    state_changed_at: apiTime(row.state_changed_at),
    last_known_state: knownState(row.last_known_state),
    last_execution_id: row.last_execution_id ?? null,
    last_execution: lastExecution,
    next_run: apiTime(row.next_run),
    immediate_execution_error: extra.immediateExecutionError ?? null,
    context: parseJson(row.context),
    is_public: row.is_public === 1,
    view_count: row.view_count ?? 0,
    subscriber_count: row.subscriber_count ?? 0,
    forked_from_task_id: row.forked_from_task_id ?? null,
  };
}

// Time rules carried over from the Python scheduler.

export const HOUR_MS = 3_600_000;
export const FALLBACK_MS = 24 * HOUR_MS;

// D1 stores timestamps as fixed-width UTC text with microseconds.
export function d1Time(ms: number): string {
  return new Date(ms).toISOString().replace(/Z$/, "000Z");
}

// Parse an ISO time as Python's _parse_next_run does: a value without an
// offset is UTC, and anything unparseable is null.
export function parseTime(value: string | null | undefined): number | null {
  let text = value?.trim();
  if (!text) return null;
  text = text.replace(/^(\d{4}-\d{2}-\d{2})[ t]/, "$1T");
  if (text.includes("T") && !/(z|[+-]\d{2}:?\d{2})$/i.test(text)) text += "Z";
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

// _resolve_next_run: the agent's next_run if it is in the future, otherwise
// now + 24 h. A null next_run never completes a watch.
export function resolveNextRun(value: string | null, nowMs: number): number {
  const ms = parseTime(value);
  return ms !== null && ms > nowMs ? ms : nowMs + FALLBACK_MS;
}

// Seeding (creation, resume, cutover): a past or missing next_run runs soon,
// spread over 60-600 s so a backlog does not fire at once (migrate.py).
export function seedWakeAt(value: string | null, nowMs: number, random: () => number = Math.random): number {
  const ms = parseTime(value);
  return ms !== null && ms > nowMs ? ms : nowMs + 60_000 + Math.floor(random() * 540_000);
}

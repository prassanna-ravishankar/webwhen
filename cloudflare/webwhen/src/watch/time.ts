// Time rules carried over from the Python scheduler.

export const HOUR_MS = 3_600_000;
export const FALLBACK_MS = 24 * HOUR_MS;

// D1 stores timestamps as fixed-width UTC text with microseconds.
export function d1Time(ms: number): string {
  return new Date(ms).toISOString().replace(/Z$/, "000Z");
}

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?)?(?:(Z)|([+-])(\d{2})(?::?(\d{2}))?)?$/i;

// Parse an ISO time as Python's _parse_next_run (datetime.fromisoformat) does:
// extended ISO only, a value without an offset is UTC, and anything else,
// including impossible dates, is null. Date.parse is not used: it accepts far
// more ("2027", "December 20, 2026") and rolls 30 February over.
export function parseTime(value: string | null | undefined): number | null {
  const text = value?.trim().replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T");
  const m = text ? ISO.exec(text) : null;
  if (!m) return null;
  const [y, mo, d, h = 0, mi = 0, sec = 0] = [m[1], m[2], m[3], m[4], m[5], m[6]].map((v) => (v === undefined ? undefined : Number(v))) as number[];
  const ms = m[7] ? Number(m[7].padEnd(6, "0").slice(0, 3)) : 0;
  const local = Date.UTC(y, mo - 1, d, h, mi, sec, ms);
  const check = new Date(local);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || check.getUTCHours() !== h || check.getUTCMinutes() !== mi || check.getUTCSeconds() !== sec) {
    return null;
  }
  const offsetMin = m[9] ? (m[9] === "-" ? -1 : 1) * (Number(m[10]) * 60 + Number(m[11] ?? 0)) : 0;
  return local - offsetMin * 60_000;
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

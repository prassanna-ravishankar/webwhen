// Error classification and retry policy for a failed run, carried over from
// backend scheduler/errors.py: the same categories, patterns, user messages,
// delays and retry counts. Python's asyncpg type checks become D1's error text.

export type ErrorCategory =
  | "rate_limit"
  | "billing"
  | "limit"
  | "timeout"
  | "network"
  | "agent_error"
  | "user_error"
  | "system_error"
  | "unknown";

/** A run that cannot succeed as configured (for example a connector watch here). */
export class RunConfigError extends Error {}

/** The turn's own deadline passed. */
export class TurnDeadline extends Error {
  constructor(ms: number) {
    super(`turn timed out after ${Math.round(ms / 1000)} s`);
  }
}

// Checked before rate limits: these bodies also say "quota", but mean an
// account is out of credits, which no backoff fixes.
const BILLING = ["insufficient_quota", "credits are depleted", "status_code: 402"];
const RATE_LIMIT = ["429", "rate limit", "quota"];
const TIMEOUT = ["timeout", "timed out"];
const NETWORK = ["connection refused", "connection reset", "connection error", "failed to send", "all connection attempts", "network connection lost", "fetch failed"];
const SYSTEM = ["d1_error", "database"];
const AGENT = ["agent task failed", "agent returned error", "turn failed", "a run is already in progress"];
const USER = ["invalid", "malformed"];

export function classifyError(error: unknown): ErrorCategory {
  if (error instanceof RunConfigError) return "user_error";
  const e = error instanceof Error ? error : new Error(String(error));
  const type = e.name.toLowerCase();
  const text = e.message.toLowerCase();
  const has = (ps: string[]) => ps.some((p) => text.includes(p));
  if (has(BILLING)) return "billing";
  if (has(RATE_LIMIT)) return "rate_limit";
  if (e instanceof TurnDeadline || type.includes("timeout") || has(TIMEOUT)) return "timeout";
  if (type.includes("connection") || has(NETWORK)) return "network";
  if (has(SYSTEM)) return "system_error";
  if (has(AGENT)) return "agent_error";
  if (has(USER)) return "user_error";
  return "unknown";
}

const MESSAGES: Partial<Record<ErrorCategory, string>> = {
  rate_limit: "Temporarily unable to process due to high demand. We'll retry automatically.",
  billing: "Temporarily unable to run this check. We'll try again at the next scheduled run.",
  limit: "This check needed more searching than one run allows. We'll try again.",
  timeout: "The search took longer than expected. We'll try again shortly.",
  network: "Temporary connection issue. Retrying automatically.",
  agent_error: "Unable to complete the search. We'll try again.",
};

export function userMessage(error: unknown, category: ErrorCategory): string {
  if (category === "user_error") {
    const text = String(error instanceof Error ? error.message : error).toLowerCase();
    if (text.includes("invalid")) return "The request contains invalid data. Please check your input and try again.";
    if (text.includes("malformed")) return "The request is malformed. Please check the format and try again.";
    return "Unable to process your request. Please check your input and try again.";
  }
  return MESSAGES[category] ?? "An unexpected error occurred. We'll retry automatically.";
}

// [base seconds, multiplier, cap seconds]
const DELAYS: Partial<Record<ErrorCategory, [number, number, number]>> = {
  rate_limit: [30, 4, 3600],
  timeout: [10, 3, 300],
  network: [10, 3, 300],
  agent_error: [60, 3, 900],
};
const DEFAULT_DELAY: [number, number, number] = [300, 3, 3600];

const MAX_RETRIES: Record<ErrorCategory, number> = {
  rate_limit: 5,
  billing: 0,
  limit: 1,
  timeout: 3,
  network: 3,
  agent_error: 2,
  user_error: 0,
  system_error: 1,
  unknown: 2,
};

export function retryDelayS(category: ErrorCategory, attempt: number): number {
  const [base, mult, cap] = DELAYS[category] ?? DEFAULT_DELAY;
  return Math.min(base * mult ** attempt, cap);
}

export function shouldRetry(category: ErrorCategory, attempt: number): boolean {
  return attempt < MAX_RETRIES[category];
}

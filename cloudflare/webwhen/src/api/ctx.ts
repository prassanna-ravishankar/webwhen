// What a route handler gets: the request, D1, the caller, and the ports to
// the rest of the runtime. app.ts builds it; tests replace the ports.
import type { Composio } from "../connectors/composio";
import type { User } from "./auth";
import { parse, type Parsed, type Spec } from "./validate";

export interface Schedule {
  // Arm the watch's next run (WatchAgent.seed); the time it is armed for.
  seed(taskId: string, nextRun: string): Promise<number | void>;
  // Disarm it (WatchAgent.stop). A pause keeps a manual run still to come.
  stop(taskId: string, keepManualRun?: boolean): Promise<void>;
  // Run it now (WatchAgent.runNow): the new pending execution, or null when a
  // run is already open (without force) or a turn is running (with force).
  runNow(taskId: string, force: boolean): Promise<{ executionId: string; startedAtMs: number } | null>;
}

// A Clerk user as users.get returns it: the primary email (null when there is
// none) and the first name.
export interface ClerkProfile {
  email: string | null;
  firstName: string | null;
}

// A verification email (novu_service.send_verification_email). key makes a
// retried trigger idempotent. Never throws: Python ignores the outcome.
export interface VerificationEmail {
  key: string;
  email: string;
  code: string;
  userName: string;
  expiresInMinutes: number;
}

export interface ApiCtx {
  req: Request;
  db: D1Database;
  user: User | null;
  schedule: Schedule;
  // Clerk's users.get. Throws HttpError(503) when Clerk is not configured.
  clerkProfile(clerkUserId: string): Promise<ClerkProfile>;
  maxActiveTasks: number;
  // settings.max_users, for /public/stats.
  maxUsers: number;
  // settings.frontend_url, for links back to the app.
  frontendUrl: string;
  now(): number;
  waitUntil(p: Promise<unknown>): void;
  // The route's rate limit. slowapi's decorator checks it inside the
  // endpoint, so after auth and validation: validated() calls it.
  rateLimit(): Promise<void>;
  sendVerificationEmail(m: VerificationEmail): Promise<void>;
  // Outbound HTTP, for the webhook test delivery.
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
  // Composio's connected-accounts API.
  composio: Composio;
  // Signs the unsubscribe links in watch emails.
  unsubscribeSecret: string | undefined;
  // settings.api_url, for the Composio OAuth callback.
  apiUrl: string;
}

// Validate the request, then apply the route's rate limit.
export async function validated(c: ApiCtx, params: Record<string, string>, spec: Spec): Promise<Parsed> {
  const parsed = await parse(c.req, params, spec);
  await c.rateLimit();
  return parsed;
}

// The caller, on a route that requires one.
export const caller = (c: ApiCtx): User => c.user!;

// secrets.token_urlsafe(n).
export function tokenUrlsafe(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

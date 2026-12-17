import type { Ports, WebhookConfig } from "./ports";
import { sign } from "./signature";

export interface WebhookEvent {
  id: string; // the execution id; receivers dedupe on it (X-Webwhen-Delivery)
  event_type: "task.condition_met";
  created_at: number;
  object: "event";
  api_version: "v1";
  data: Record<string, unknown>;
}

// The exact bytes sent on every attempt, in the Python payload's field order.
export function webhookBody(e: WebhookEvent): string {
  const { id, event_type, created_at, object, api_version, data } = e;
  return JSON.stringify({ id, event_type, created_at, object, api_version, data });
}

export interface AttemptResult {
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
  signature: string;
}

const TIMEOUT_MS = 10_000;

export async function postWebhook(
  ports: Pick<Ports, "fetch" | "now">,
  config: WebhookConfig,
  body: string,
  event: Pick<WebhookEvent, "id" | "event_type">,
): Promise<AttemptResult> {
  const timestamp = Math.floor(ports.now() / 1000);
  const signature = await sign(body, config.secret, timestamp);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Webwhen-Webhooks/1.0",
    "X-Webwhen-Event": event.event_type,
    "X-Webwhen-Signature": signature,
    "X-Webwhen-Delivery": event.id,
    "X-Webwhen-Timestamp": String(timestamp),
  };
  const reserved = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(config.headers)) {
    if (!reserved.has(k.toLowerCase())) headers[k] = v;
  }
  try {
    const response = await ports.fetch(config.url, {
      method: "POST",
      headers,
      body,
      // As httpx does by default: a redirect is a failed attempt. Following it
      // would turn the POST into a bodiless GET and count it as delivered.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return { ok: true, httpStatus: response.status, error: null, signature };
    const text = await readPrefix(response, 200);
    return { ok: false, httpStatus: response.status, error: `HTTP ${response.status}: ${text}`, signature };
  } catch (e) {
    const err = e as Error;
    const error = err.name === "TimeoutError" ? `Timeout after ${TIMEOUT_MS / 1000}s` : `Request error: ${err.message}`;
    return { ok: false, httpStatus: null, error, signature };
  }
}

// The first `chars` characters of a body, without reading the rest.
export async function readPrefix(response: Response, chars: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (text.length < chars) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return text.slice(0, chars);
}

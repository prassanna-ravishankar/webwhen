import type { Ports } from "./ports";
import { readPrefix } from "./webhook";

export type NovuResult =
  | { status: "sent"; transactionId: string | null }
  | { status: "skipped" }
  | { status: "failed"; error: string };

// Thrown for outcomes worth retrying (5xx, 429, 409 in progress, network).
export class RetryableNovuError extends Error {}

// Trigger a Novu workflow once per (execution, kind). The Idempotency-Key
// header and transactionId both derive from the execution, so a step that is
// retried after Novu already accepted the trigger does not send twice.
// Per Novu's docs, a repeated Idempotency-Key gets the cached response once the
// first request completes, and 409 while it is still in progress (retried
// here). Idempotency-Key is enabled per organisation, and what a repeated
// transactionId returns is not documented: both are to be checked against the
// dev Novu environment in Phase 3 before this goes live.
export async function triggerNovu(
  ports: Pick<Ports, "fetch" | "novu">,
  key: string,
  workflowId: string,
  recipient: string,
  payload: Record<string, unknown>,
): Promise<NovuResult> {
  if (!ports.novu.secretKey) return { status: "skipped" };
  let response: Response;
  try {
    response = await ports.fetch(`${ports.novu.apiUrl}/v1/events/trigger`, {
      method: "POST",
      headers: {
        Authorization: `ApiKey ${ports.novu.secretKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        name: workflowId,
        to: { subscriberId: recipient, email: recipient },
        payload,
        transactionId: key,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new RetryableNovuError(`Novu request failed: ${(e as Error).message}`);
  }
  if (response.ok) {
    const body = (await response.json().catch(() => ({}))) as { data?: { transactionId?: string } };
    return { status: "sent", transactionId: body.data?.transactionId ?? null };
  }
  if (response.status >= 500 || response.status === 429 || response.status === 409) {
    throw new RetryableNovuError(`Novu HTTP ${response.status}`);
  }
  return { status: "failed", error: `Novu HTTP ${response.status}: ${await readPrefix(response, 200)}` };
}

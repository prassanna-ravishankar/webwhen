import { z } from "zod";

// The run's answer: the TS twin of MonitoringResponse (torale-agent/models.py).
// Field names and descriptions match, so the backend contract carries over.
export const verdictSchema = z.object({
  evidence: z.string().describe("Internal reasoning and audit trail (not user-facing)"),
  sources: z.array(z.string()).describe("URLs backing the evidence"),
  confidence: z.number().int().min(0).max(100).describe("Confidence level 0-100"),
  next_run: z
    .string()
    .nullable()
    .optional()
    .describe("ISO timestamp for the next check. Null is accepted, but the runtime replaces it with a fallback run."),
  notification: z
    .string()
    .nullable()
    .optional()
    .describe("Markdown message for the user, or null if nothing to report"),
  topic: z
    .string()
    .nullable()
    .optional()
    .describe("A short, specific 3-5 word title for this watch (e.g. 'iPhone 16 Release'), if one is needed."),
});

export type Verdict = z.infer<typeof verdictSchema>;

export interface ActivityStep {
  tool: string;
  detail: string;
}

/** A verdict as the runtime stores it: no notification means null, never "". */
export function normalize(v: Verdict): Verdict {
  const notification = v.notification?.trim() ? v.notification : null;
  return { ...v, notification, next_run: v.next_run ?? null, topic: v.topic ?? null };
}

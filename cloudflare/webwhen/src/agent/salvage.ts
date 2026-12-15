// Salvage a run that reached its budget: a port of torale-agent/salvage.py.
// The run's evidence goes to one more request with only final_result
// available. A "met" answer stands only when every source it cites is the URL
// of a result in that request, and its notification is plain prose.
import type { Evidence } from "./tools";
import { normalize, type Verdict } from "./verdict";

export const SALVAGE_EVIDENCE_CHARS = 60_000;

export type Outcome = "met" | "not_met" | "uncited";

const WEB_URL = /^(https?):\/\/([A-Za-z0-9\-._~:[\]]+)([/?#][A-Za-z0-9\-._~%:/?#[\]@!$&'()*+,;=]*)?$/i;

// What Markdown, HTML and email clients turn into links. Text free of these
// cannot carry a link whose destination was not checked.
const NOT_PROSE =
  /[[\]<>\\&@`]|www\.|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}|[A-Za-z][A-Za-z0-9+.-]*:(?!\s|$)/i;

/** The URL with scheme and host lowercased, or null if it is not a plain web URL. */
export function canonical(url: string): string | null {
  const m = WEB_URL.exec(url);
  if (!m) return null;
  const [, scheme, authority, rest] = m;
  if (authority.includes("@")) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!parsed.hostname) return null;
  // An explicit port must be a valid one (URL drops default ports, so check the text).
  const port = /:(\d*)$/.exec(authority.replace(/^\[[^\]]*\]/, ""))?.[1];
  if (port !== undefined && (port === "" || Number(port) > 65535)) return null;
  return `${scheme.toLowerCase()}://${authority.toLowerCase()}${rest ?? ""}`;
}

/** The evidence as text, oldest first up to the cap, and the URLs it contains. */
export function evidenceDigest(evidence: Evidence[], maxChars = SALVAGE_EVIDENCE_CHARS): { digest: string; citable: Set<string> } {
  const blocks: string[] = [];
  const citable = new Set<string>();
  let used = 0;
  for (const item of evidence) {
    const url = canonical(item.url);
    if (url === null || !item.text.trim()) continue;
    const block = `[${item.tool}] ${url}\n${item.text}`;
    if (used + block.length > maxChars) continue;
    blocks.push(block);
    citable.add(url);
    used += block.length;
  }
  return { digest: blocks.join("\n\n"), citable };
}

/** `limit` is the limit that ended the run (budget.ts limitReached), or "no answer". */
export function checkSalvaged(v: Verdict, citable: Set<string>, limit: string): { verdict: Verdict; outcome: Outcome } {
  const cited = v.sources.map(canonical);
  const kept = cited.filter((s): s is string => s !== null && citable.has(s));
  if (!v.notification) return { verdict: normalize({ ...v, sources: kept }), outcome: "not_met" };
  if (cited.length > 0 && kept.length === cited.length && !NOT_PROSE.test(v.notification)) {
    return { verdict: normalize({ ...v, sources: kept }), outcome: "met" };
  }
  const ended = limit === "no answer" ? "ended without an answer" : `reached its ${limit}`;
  return {
    verdict: {
      evidence: `Inconclusive: the run ${ended} and the salvaged answer did not cite evidence gathered in the run. Salvaged reasoning: ${v.evidence}`,
      sources: kept,
      confidence: 0,
      next_run: null,
      notification: null,
      topic: v.topic ?? null,
    },
    outcome: "uncited",
  };
}

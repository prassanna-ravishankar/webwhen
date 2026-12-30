// The Composio client against the SDK's recorded behaviour
// (fixtures/make_composio_wire.py): the same requests, the same outcome.
import { describe, expect, it } from "vitest";

import { Composio, ComposioClientError } from "../src/connectors/composio";
import wire from "./fixtures/composio-wire.json";

type Canned = { status: number; body?: unknown; raw?: string; headers?: Record<string, string | null> };
const BASE = "http://stub.test";
// Sent per request, so not in the recording; checked separately.
const VARYING = new Set(["x-api-key", "x-request-id"]);

function snake(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(snake);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), x]));
  return v ?? null;
}

describe("Composio wire, recorded from composio 0.11.5", () => {
  for (const c of wire.cases) {
    it(c.name, async () => {
      const queue = [...(c.responses as Canned[])];
      const seen: object[] = [];
      const ids: string[] = [];
      const fetch = async (input: Request | string, init?: RequestInit) => {
        const url = new URL(String(input));
        const h = new Headers(init?.headers);
        expect(h.get("x-api-key")).toBe("synthetic-key");
        ids.push(h.get("x-request-id") ?? "");
        const headers = Object.fromEntries([...h.entries()].filter(([k]) => !VARYING.has(k)).sort(([a], [b]) => (a < b ? -1 : 1)));
        seen.push({ method: init?.method ?? "GET", path: url.pathname + url.search, headers, body: init?.body ? JSON.parse(String(init.body)) : null });
        const r = queue.length > 1 ? queue.shift()! : queue[0];
        // A header given as null is left out.
        const hs = Object.fromEntries(Object.entries({ "content-type": "application/json", ...r.headers }).filter(([, v]) => v !== null)) as Record<string, string>;
        const body = r.raw !== undefined ? r.raw : JSON.stringify(r.body ?? {});
        return new Response(r.status === 204 ? null : body, { status: r.status, headers: hs });
      };
      const cz = new Composio({ apiKey: "synthetic-key", baseUrl: BASE, fetch: fetch as typeof globalThis.fetch, sleep: async () => {} });
      let outcome: object;
      try {
        const v =
          c.call === "list" ? await cz.listConnections(wire.user_id)
          : c.call === "initiate" ? await cz.initiate(wire.user_id, "notion", wire.callback_url)
          : await cz.deleteConnection(c.account_id);
        outcome = { value: snake(v) };
      } catch (e) {
        outcome = { error: e instanceof ComposioClientError ? "client" : "other" };
      }
      expect(outcome).toEqual("value" in c ? { value: c.value } : { error: c.error });
      expect(seen).toEqual(c.requests);
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
    });
  }
});

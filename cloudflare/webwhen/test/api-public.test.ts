// Routes without auth, against answers recorded from the Python API on the
// same synthetic seed (fixtures/make_public_golden.py).
import { beforeAll, describe, expect, it } from "vitest";

import golden from "./fixtures/public-golden.json";
import seed from "./fixtures/public-seed.json";
import { call, E, setupApi } from "./api-helpers";

const D1_BOOL = new Set(["is_active", "is_public"]);
const value = (k: string, v: unknown) => (typeof v === "boolean" && D1_BOOL.has(k) ? (v ? 1 : 0) : v);

async function load(): Promise<void> {
  for (const table of ["users", "tasks", "task_executions", "task_templates", "waitlist"] as const) {
    for (const row of seed[table] as Record<string, unknown>[]) {
      // tasks.last_execution_id points at an execution: set it after them.
      const cols = Object.keys(row).filter((k) => k !== "last_execution_id");
      await E.DB.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
        .bind(...cols.map((k) => value(k, row[k])))
        .run();
    }
  }
  for (const t of seed.tasks) {
    if (t.last_execution_id) await E.DB.prepare("UPDATE tasks SET last_execution_id = ? WHERE id = ?").bind(t.last_execution_id, t.id).run();
  }
}

beforeAll(async () => {
  await setupApi();
  await load();
});

// Python declares xmlns:atom twice on <rss>, which no XML parser accepts.
const wellFormed = (xml: string) => xml.replace(' version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"', ' version="2.0"');

describe("public routes match the Python API's answers", () => {
  it("answers every recorded case alike, in order", async () => {
    for (const c of golden) {
      const res = await call(c.method, c.path, c.body === null ? {} : { body: c.body });
      const label = `${c.method} ${c.path} ${JSON.stringify(c.body)}`;
      expect(res.status, label).toBe(c.status);
      expect(res.headers.get("content-type"), label).toBe(c.content_type);
      const text = typeof res.json === "string" ? res.json : JSON.stringify(res.json);
      expect(text, label).toBe(c.content_type === "application/rss+xml" ? wellFormed(c.text) : c.text);
    }
  });

  it("sorts as Postgres: NULL views first when popular; None for a NULL condition", async () => {
    const [t1, t2] = seed.tasks;
    await E.DB.prepare("UPDATE tasks SET view_count = NULL WHERE id = ?").bind(t1.id).run();
    const popular = await call("GET", "/api/v1/public/tasks?sort_by=popular");
    expect(popular.json.tasks.map((t: { id: string }) => t.id)).toEqual([t1.id, t2.id]);
    await E.DB.prepare("UPDATE tasks SET view_count = 3, condition_description = NULL WHERE id = ?").bind(t1.id).run();
    expect((await call("GET", `/tasks/${t1.id}/rss`)).json).toContain("<description>Monitoring results for: None</description>");
  });

  it("counts a public view", async () => {
    const id = seed.tasks[0].id;
    const before = await E.DB.prepare("SELECT view_count FROM tasks WHERE id = ?").bind(id).first<number>("view_count");
    expect((await call("GET", `/api/v1/public/tasks/id/${id}`)).status).toBe(200);
    expect(await E.DB.prepare("SELECT view_count FROM tasks WHERE id = ?").bind(id).first<number>("view_count")).toBe(before! + 1);
  });
});

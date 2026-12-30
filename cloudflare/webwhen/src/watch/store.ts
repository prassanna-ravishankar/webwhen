import { d1Time } from "./time";

// What the watch runtime reads and writes outside its own Durable Object.
export interface WatchStore {
  // The kill switch. A missing flag counts as on.
  paused(): Promise<boolean>;
  // Mirror the armed wake into tasks.next_run, only while the watch is
  // active. Returns false when it is not, so the caller stops.
  mirrorNextRun(taskId: string, atMs: number): Promise<boolean>;
}

export class D1WatchStore implements WatchStore {
  constructor(private readonly db: D1Database) {}

  async paused(): Promise<boolean> {
    const row = await this.db.prepare("SELECT enabled FROM runtime_flags WHERE name = 'watches_paused'").first<{ enabled: number }>();
    return row === null || row.enabled === 1;
  }

  async mirrorNextRun(taskId: string, atMs: number): Promise<boolean> {
    const r = await this.db
      .prepare("UPDATE tasks SET next_run = ? WHERE id = ? AND state = 'active'")
      .bind(d1Time(atMs), taskId)
      .run();
    return r.meta.changes > 0;
  }
}

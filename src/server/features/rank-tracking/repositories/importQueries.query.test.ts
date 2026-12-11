import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as ImportQueriesModule from "./importQueries";
import type * as SnapshotQueriesModule from "./snapshotQueries";

vi.mock("cloudflare:workers", () => ({
  env: { DATABASE_PROVIDER: "d1" },
}));

// Real in-memory SQLite: the imported run must be what the tracker reads as
// the latest positions, and importing the same day again must replace it.
describe("replaceImportedRun", () => {
  let client: Client;
  let replaceImportedRun: typeof ImportQueriesModule.replaceImportedRun;
  let getLatestSnapshotsForKeywords: typeof SnapshotQueriesModule.getLatestSnapshotsForKeywords;

  beforeAll(async () => {
    client = createClient({ url: "file::memory:" });
    const testDb = drizzle(client);
    vi.doMock("@/db", () => ({ db: testDb }));
    vi.doMock("@/db/runBatch", () => ({
      DB_BATCH_SIZE: 100,
      executeInBatches: async <T>(
        items: T[],
        build: (tx: typeof testDb, item: T) => Promise<unknown>,
      ) => {
        for (const item of items) await build(testDb, item);
      },
    }));
    await client.executeMultiple(`
      CREATE TABLE rank_check_runs (
        id TEXT PRIMARY KEY,
        config_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        keywords_total INTEGER NOT NULL DEFAULT 0,
        keywords_checked INTEGER NOT NULL DEFAULT 0,
        is_subset_run INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE TABLE rank_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        tracking_keyword_id TEXT NOT NULL,
        keyword TEXT NOT NULL,
        device TEXT NOT NULL,
        position INTEGER,
        url TEXT,
        serp_features TEXT,
        checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE UNIQUE INDEX rank_snapshots_run_keyword_device_idx
        ON rank_snapshots (run_id, tracking_keyword_id, device);
    `);
    ({ replaceImportedRun } = await import("./importQueries"));
    ({ getLatestSnapshotsForKeywords } = await import("./snapshotQueries"));
  });

  afterAll(() => client.close());

  beforeEach(async () => {
    await client.executeMultiple(`
      DELETE FROM rank_snapshots;
      DELETE FROM rank_check_runs;
      INSERT INTO rank_check_runs (id, config_id, project_id, status, keywords_total, started_at)
        VALUES ('run_paid', 'cfg_1', 'proj_1', 'completed', 2, '2026-12-03 17:00:00');
      INSERT INTO rank_snapshots (run_id, tracking_keyword_id, keyword, device, position, checked_at) VALUES
        ('run_paid', 'kw_a', 'harness benchmarks', 'desktop', 13, '2026-12-03 17:07:04'),
        ('run_paid', 'kw_b', 'nodex', 'desktop', 20, '2026-12-03 17:07:04');
    `);
  });

  const importDay = (position: number) =>
    replaceImportedRun({
      runId: "run_import",
      configId: "cfg_1",
      projectId: "proj_1",
      startedAt: "2026-12-08 12:00:00",
      completedAt: "2026-12-11T08:00:00.000Z",
      snapshots: [
        {
          trackingKeywordId: "kw_a",
          keyword: "harness benchmarks",
          device: "desktop",
          position,
          url: "https://example.com/guide",
        },
      ],
    });

  it("becomes the latest position for imported keywords and leaves the rest alone", async () => {
    expect(await importDay(7)).toEqual({ replaced: false });

    const latest = await getLatestSnapshotsForKeywords("cfg_1");
    const byKeyword = Object.fromEntries(
      latest.map((s) => [s.trackingKeywordId, [s.position, s.checkedAt]]),
    );
    expect(byKeyword).toEqual({
      kw_a: [7, "2026-12-08 12:00:00"],
      kw_b: [20, "2026-12-03 17:07:04"],
    });

    const run = await client.execute(
      "SELECT status, keywords_total, keywords_checked, is_subset_run FROM rank_check_runs WHERE id = 'run_import'",
    );
    expect(run.rows[0]).toMatchObject({
      status: "completed",
      keywords_total: 1,
      keywords_checked: 1,
      is_subset_run: 0,
    });
  });

  it("replaces the same day's import instead of adding a second check", async () => {
    await importDay(7);
    expect(await importDay(5)).toEqual({ replaced: true });

    const runs = await client.execute(
      "SELECT count(*) AS n FROM rank_check_runs WHERE id = 'run_import'",
    );
    const snaps = await client.execute(
      "SELECT position FROM rank_snapshots WHERE run_id = 'run_import'",
    );
    expect(runs.rows[0].n).toBe(1);
    expect(snaps.rows.map((r) => r.position)).toEqual([5]);
  });
});

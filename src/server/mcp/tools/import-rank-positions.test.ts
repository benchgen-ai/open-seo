import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { importRankPositionsTool } from "./import-rank-positions";
import { makeToolContext, textContent } from "./tool-test-support";

const mocks = vi.hoisted(() => ({
  getAccessibleProject: vi.fn(),
  importRankPositions: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: { getAccessibleProject: mocks.getAccessibleProject },
}));
vi.mock("@/server/features/rank-tracking/services/importPositions", () => ({
  importRankPositions: mocks.importRankPositions,
}));

const projectId = "11111111-1111-4111-8111-111111111111";
const trackerId = "22222222-2222-4222-8222-222222222222";
const schema = z.object(importRankPositionsTool.config.inputSchema);

describe("import_rank_positions", () => {
  beforeEach(() => {
    mocks.getAccessibleProject.mockResolvedValue({ id: projectId });
  });

  it("accepts averages and nulls, and needs a keyword or its id on each row", () => {
    const base = {
      projectId,
      trackerId,
      source: "search-console",
      checkedAt: "2026-12-08",
    };
    expect(
      schema.safeParse({
        ...base,
        positions: [
          { keyword: "harness benchmarks", device: "desktop", position: 7.4 },
          { keyword: "nodex", device: "mobile", position: null },
        ],
      }).success,
    ).toBe(true);
    expect(
      schema.safeParse({
        ...base,
        positions: [{ device: "desktop", position: 3 }],
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        ...base,
        source: "../etc",
        positions: [{ keyword: "x", device: "desktop", position: 3 }],
      }).success,
    ).toBe(false);
  });

  it("passes the rows to the service and reports what was skipped", async () => {
    mocks.importRankPositions.mockResolvedValue({
      runId: "run_1",
      replaced: false,
      day: "2026-12-08",
      imported: 2,
      keywords: 1,
      skipped: [
        {
          index: 2,
          keyword: "not tracked",
          device: "desktop",
          reason: "unknown keyword",
        },
      ],
    });
    const positions = [
      {
        keyword: "harness benchmarks",
        device: "desktop" as const,
        position: 7.4,
      },
      { keyword: "harness benchmarks", device: "mobile" as const, position: 9 },
      { keyword: "not tracked", device: "desktop" as const, position: 2 },
    ];
    const result = await importRankPositionsTool.handler(
      {
        projectId,
        trackerId,
        source: "search-console",
        checkedAt: "2026-12-08",
        positions,
      },
      makeToolContext(),
    );

    expect(mocks.importRankPositions).toHaveBeenCalledWith({
      projectId,
      configId: trackerId,
      source: "search-console",
      checkedAt: "2026-12-08",
      rows: positions,
    });
    expect(result.structuredContent).toMatchObject({
      runId: "run_1",
      imported: 2,
      keywords: 1,
      replaced: false,
    });
    expect(textContent(result)).toContain(
      "Imported 2 position(s) for 1 keyword(s) from search-console for 2026-12-08",
    );
    expect(textContent(result)).toContain(
      "not tracked (desktop): unknown keyword",
    );
  });
});

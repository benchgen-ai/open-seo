import { describe, expect, it, vi } from "vitest";
import {
  importRunId,
  parseCheckedAt,
  planPositionImport,
} from "./importPositions";

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/db", () => ({ db: {} }));

const keywords = [
  { id: "kw_a", keyword: "harness benchmarks", matchCase: false },
  { id: "kw_b", keyword: "Nodex", matchCase: true },
];

describe("planPositionImport", () => {
  it("matches keywords by text or id, rounds averages, and skips what the tracker doesn't have", () => {
    const plan = planPositionImport({
      devices: "both",
      keywords,
      rows: [
        { keyword: "Harness Benchmarks ", device: "desktop", position: 7.4 },
        { trackingKeywordId: "kw_a", device: "mobile", position: 12.5 },
        { keyword: "Nodex", device: "desktop", position: null },
        { keyword: "nodex", device: "mobile", position: 3 },
        { keyword: "not tracked", device: "desktop", position: 2 },
        { keyword: "harness benchmarks", device: "desktop", position: 9 },
        { keyword: "harness benchmarks", device: "desktop", position: 0.4 },
      ],
    });

    expect(plan.snapshots).toEqual([
      {
        trackingKeywordId: "kw_a",
        keyword: "harness benchmarks",
        device: "desktop",
        position: 7,
        url: null,
      },
      {
        trackingKeywordId: "kw_a",
        keyword: "harness benchmarks",
        device: "mobile",
        position: 13,
        url: null,
      },
      {
        trackingKeywordId: "kw_b",
        keyword: "Nodex",
        device: "desktop",
        position: null,
        url: null,
      },
    ]);
    expect(plan.skipped.map((s) => [s.index, s.reason])).toEqual([
      [3, "unknown keyword"],
      [4, "unknown keyword"],
      [5, "repeated"],
      [6, "repeated"],
    ]);
  });

  it("skips devices a single-device tracker doesn't check", () => {
    const plan = planPositionImport({
      devices: "mobile",
      keywords,
      rows: [
        { keyword: "harness benchmarks", device: "desktop", position: 4 },
        { keyword: "harness benchmarks", device: "mobile", position: 4 },
      ],
    });
    expect(plan.snapshots.map((s) => s.device)).toEqual(["mobile"]);
    expect(plan.skipped[0].reason).toBe("device not tracked");
  });
});

describe("parseCheckedAt", () => {
  const now = new Date("2026-12-11T08:00:00.000Z");

  it("reads a day as noon UTC and keeps full timestamps", () => {
    expect(parseCheckedAt("2026-12-08", now).toISOString()).toBe(
      "2026-12-08T12:00:00.000Z",
    );
    expect(parseCheckedAt("2026-12-08T06:30:00Z", now).toISOString()).toBe(
      "2026-12-08T06:30:00.000Z",
    );
  });

  it("rejects non-dates and future days", () => {
    expect(() => parseCheckedAt("last week", now)).toThrow(/not a date/);
    expect(() => parseCheckedAt("2026-12-14", now)).toThrow(/future/);
  });
});

describe("importRunId", () => {
  it("is a stable UUID per tracker, source and day", async () => {
    const a = await importRunId("cfg_1", "search-console", "2026-12-08");
    expect(a).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(await importRunId("cfg_1", "Search-Console", "2026-12-08")).toBe(a);
    expect(await importRunId("cfg_1", "search-console", "2026-12-09")).not.toBe(
      a,
    );
    expect(await importRunId("cfg_1", "csv", "2026-12-08")).not.toBe(a);
  });
});

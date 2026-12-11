import type { rankTrackingConfigs, rankTrackingKeywords } from "@/db/schema";
import { RankTrackingRepository } from "@/server/features/rank-tracking/repositories/RankTrackingRepository";
import {
  replaceImportedRun,
  type ImportedSnapshot,
} from "@/server/features/rank-tracking/repositories/importQueries";
import { toRankTrackingTimestamp } from "@/server/features/rank-tracking/rankTrackingTimestamps";
import { AppError } from "@/server/lib/errors";
import { getValidatedConfig } from "./RankTrackingKeywordService";

// Positions from a source other than DataForSEO (Search Console, a CSV from
// another tool, a script) saved as an ordinary completed check, so the
// tracker, its history, charts and reports use them like any other check.

export type ImportPositionRow = {
  keyword?: string;
  trackingKeywordId?: string;
  device: "desktop" | "mobile";
  /** 1-based position; null means checked but not found. */
  position: number | null;
  url?: string | null;
};

export type SkippedImportRow = {
  index: number;
  keyword: string;
  device: string;
  reason: "unknown keyword" | "device not tracked" | "repeated";
};

type Config = typeof rankTrackingConfigs.$inferSelect;
type Keyword = typeof rankTrackingKeywords.$inferSelect;

/** Match rows to the tracker's keywords and devices. Pure, for testing. */
export function planPositionImport(input: {
  devices: Config["devices"];
  keywords: Pick<Keyword, "id" | "keyword" | "matchCase">[];
  rows: ImportPositionRow[];
}): { snapshots: ImportedSnapshot[]; skipped: SkippedImportRow[] } {
  const tracked: Array<"desktop" | "mobile"> =
    input.devices === "both" ? ["desktop", "mobile"] : [input.devices];
  const byId = new Map(input.keywords.map((k) => [k.id, k]));
  const byText = new Map<string, Pick<Keyword, "id" | "keyword">>();
  for (const k of input.keywords) {
    // Keywords are stored lowercased unless matchCase is set; match the same way.
    byText.set(k.matchCase ? k.keyword : k.keyword.trim().toLowerCase(), k);
  }
  const lookup = (row: ImportPositionRow) => {
    if (row.trackingKeywordId) return byId.get(row.trackingKeywordId);
    const text = row.keyword?.trim() ?? "";
    return byText.get(text) ?? byText.get(text.toLowerCase());
  };

  const snapshots: ImportedSnapshot[] = [];
  const skipped: SkippedImportRow[] = [];
  const seen = new Set<string>();
  input.rows.forEach((row, index) => {
    const label = row.keyword ?? row.trackingKeywordId ?? "";
    const keyword = lookup(row);
    const skip = (reason: SkippedImportRow["reason"]) =>
      skipped.push({ index, keyword: label, device: row.device, reason });
    if (!keyword) return skip("unknown keyword");
    if (!tracked.includes(row.device)) return skip("device not tracked");
    const key = `${keyword.id}:${row.device}`;
    if (seen.has(key)) return skip("repeated");
    seen.add(key);
    snapshots.push({
      trackingKeywordId: keyword.id,
      keyword: keyword.keyword,
      device: row.device,
      position:
        row.position === null ? null : Math.max(1, Math.round(row.position)),
      url: row.url ?? null,
    });
  });
  return { snapshots, skipped };
}

/** Parse YYYY-MM-DD (noon UTC) or a full ISO timestamp. */
export function parseCheckedAt(value: string, now = new Date()): Date {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T12:00:00.000Z`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new AppError(
      "VALIDATION_ERROR",
      `checkedAt "${value}" is not a date. Use YYYY-MM-DD or an ISO timestamp.`,
    );
  }
  // Noon UTC of today is still "today" for a caller west of UTC.
  if (date.getTime() > now.getTime() + 24 * 60 * 60 * 1000) {
    throw new AppError(
      "VALIDATION_ERROR",
      `checkedAt ${value} is in the future.`,
    );
  }
  return date;
}

/**
 * One import per tracker, source and day: the same three always give the same
 * run id, so a repeated import replaces the earlier one. Formatted as a UUID
 * (version 8, name-based) so run ids keep one shape.
 */
export async function importRunId(
  configId: string,
  source: string,
  day: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      `rank-import|${configId}|${source.toLowerCase()}|${day}`,
    ),
  );
  const b = new Uint8Array(digest).slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function importRankPositions(input: {
  projectId: string;
  configId: string;
  source: string;
  checkedAt: string;
  rows: ImportPositionRow[];
}) {
  const config = await getValidatedConfig(input.configId, input.projectId);
  if (!config.isActive) {
    throw new AppError(
      "VALIDATION_ERROR",
      "This rank tracker is archived. Restore it before importing positions.",
    );
  }
  const checkedAt = parseCheckedAt(input.checkedAt);
  const keywords = await RankTrackingRepository.getKeywordsForConfig(config.id);
  const plan = planPositionImport({
    devices: config.devices,
    keywords,
    rows: input.rows,
  });
  if (plan.snapshots.length === 0) {
    throw new AppError(
      "VALIDATION_ERROR",
      "None of the rows match a keyword and device in this tracker, so nothing was imported. Add the keywords with add_rank_tracking_keywords first.",
    );
  }

  const day = checkedAt.toISOString().slice(0, 10);
  const runId = await importRunId(config.id, input.source, day);
  const { replaced } = await replaceImportedRun({
    runId,
    configId: config.id,
    projectId: input.projectId,
    startedAt: toRankTrackingTimestamp(checkedAt),
    completedAt: new Date().toISOString(),
    snapshots: plan.snapshots,
  });

  // lastCheckedAt only moves forward: importing an old day must not make the
  // tracker look less fresh than its newest check.
  const last = config.lastCheckedAt ? Date.parse(config.lastCheckedAt) : 0;
  if (!(last >= checkedAt.getTime())) {
    await RankTrackingRepository.updateConfig(config.id, input.projectId, {
      lastCheckedAt: checkedAt.toISOString(),
    });
  }

  return {
    runId,
    replaced,
    day,
    imported: plan.snapshots.length,
    keywords: new Set(plan.snapshots.map((s) => s.trackingKeywordId)).size,
    skipped: plan.skipped,
  };
}

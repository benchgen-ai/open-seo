import { eq } from "drizzle-orm";
import { db } from "@/db";
import { rankCheckRuns, rankSnapshots } from "@/db/schema";
import { executeInBatches } from "@/db/runBatch";

export type ImportedSnapshot = {
  trackingKeywordId: string;
  keyword: string;
  device: "desktop" | "mobile";
  position: number | null;
  url: string | null;
};

/**
 * Save positions from another source as one completed check. Replaces the
 * run (and its snapshots) when one with this id exists, so importing a day
 * again overwrites it instead of adding a second check.
 *
 * The run is written already completed: it never holds the one-active-run
 * slot a DataForSEO check takes, so an import and a live check can't block
 * each other.
 */
export async function replaceImportedRun(input: {
  runId: string;
  configId: string;
  projectId: string;
  startedAt: string;
  completedAt: string;
  snapshots: ImportedSnapshot[];
}): Promise<{ replaced: boolean }> {
  const existing = await db
    .select({ id: rankCheckRuns.id })
    .from(rankCheckRuns)
    .where(eq(rankCheckRuns.id, input.runId))
    .limit(1);
  const replaced = existing.length > 0;
  if (replaced) {
    await db.delete(rankSnapshots).where(eq(rankSnapshots.runId, input.runId));
    await db.delete(rankCheckRuns).where(eq(rankCheckRuns.id, input.runId));
  }

  const keywordsChecked = new Set(
    input.snapshots.map((s) => s.trackingKeywordId),
  ).size;
  await db.insert(rankCheckRuns).values({
    id: input.runId,
    configId: input.configId,
    projectId: input.projectId,
    status: "completed",
    keywordsTotal: keywordsChecked,
    keywordsChecked,
    isSubsetRun: false,
    errorMessage: null,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
  });
  await executeInBatches(input.snapshots, (tx, snapshot) =>
    tx.insert(rankSnapshots).values({
      ...snapshot,
      runId: input.runId,
      serpFeatures: null,
      checkedAt: input.startedAt,
    }),
  );
  return { replaced };
}

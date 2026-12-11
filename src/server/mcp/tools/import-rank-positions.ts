import { z } from "zod";
import { importRankPositions } from "@/server/features/rank-tracking/services/importPositions";
import { MAX_KEYWORDS_PER_CONFIG } from "@/shared/rank-tracking";
import { buildProjectMeta } from "@/server/mcp/context";
import { mcpResponse } from "@/server/mcp/formatters";
import { optionalMetaOutputSchema } from "@/server/mcp/output-schemas";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import { projectIdSchema } from "@/server/mcp/schemas";

const positionRowSchema = z
  .object({
    keyword: z
      .string()
      .min(1)
      .optional()
      .describe("The tracked keyword, as get_rank_tracker lists it."),
    trackingKeywordId: z
      .string()
      .uuid()
      .optional()
      .describe("Or its trackingKeywordId from get_rank_tracker."),
    device: z.enum(["desktop", "mobile"]),
    position: z
      .number()
      .min(1)
      .max(1000)
      .nullable()
      .describe(
        "Position in Google, 1 = first. Decimals (an average) are rounded to the nearest whole position. null = checked and not found.",
      ),
    url: z
      .string()
      .url()
      .nullable()
      .optional()
      .describe("The site's page at that position."),
  })
  .refine((row) => Boolean(row.keyword || row.trackingKeywordId), {
    message: "Give keyword or trackingKeywordId.",
  });

const inputSchema = {
  projectId: projectIdSchema,
  trackerId: z
    .string()
    .uuid()
    .describe("Rank tracker ID from get_rank_tracker."),
  source: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/)
    .describe(
      "Where the positions come from, e.g. 'search-console'. The tracker keeps one import per source and day: importing the same source and day again replaces it.",
    ),
  checkedAt: z
    .string()
    .describe(
      "The day the positions are for: YYYY-MM-DD (saved as noon UTC) or an ISO timestamp. Not in the future.",
    ),
  positions: z
    .array(positionRowSchema)
    .min(1)
    .max(MAX_KEYWORDS_PER_CONFIG * 2)
    .describe("One row per keyword and device."),
} as const;

type Args = z.infer<z.ZodObject<typeof inputSchema>>;

export const importRankPositionsTool = {
  name: "import_rank_positions",
  config: {
    title: "Import rank positions",
    description:
      "Save keyword positions from another source (Search Console, another rank tracker, a script) into a rank tracker as a completed check. The tracker, its history, movers, charts, reports and get_rank_tracker then use them like a DataForSEO check. Keywords left out keep their last position and show as not checked on that day. Rows for keywords or devices the tracker doesn't have are skipped and listed. Uses no credits and never calls DataForSEO.",
    inputSchema,
    outputSchema: z
      .object({
        trackerId: z.string(),
        runId: z.string(),
        source: z.string(),
        day: z.string(),
        replaced: z.boolean(),
        imported: z.number(),
        keywords: z.number(),
        skipped: z.array(
          z
            .object({
              index: z.number(),
              keyword: z.string(),
              device: z.string(),
              reason: z.string(),
            })
            .passthrough(),
        ),
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: Args, context) => {
    const result = await importRankPositions({
      projectId: args.projectId,
      configId: args.trackerId,
      source: args.source,
      checkedAt: args.checkedAt,
      rows: args.positions,
    });
    const skippedText = result.skipped.length
      ? ` Skipped ${result.skipped.length} row(s): ${result.skipped
          .slice(0, 10)
          .map((s) => `${s.keyword} (${s.device}): ${s.reason}`)
          .join("; ")}${result.skipped.length > 10 ? "; …" : ""}.`
      : "";
    return mcpResponse({
      text: `${result.replaced ? "Replaced" : "Imported"} ${result.imported} position(s) for ${result.keywords} keyword(s) from ${args.source} for ${result.day} into tracker ${args.trackerId} (check ${result.runId}).${skippedText}`,
      meta: buildProjectMeta(
        context,
        args.projectId,
        `/p/${args.projectId}/rank-tracking/${args.trackerId}`,
      ),
      structuredContent: {
        trackerId: args.trackerId,
        runId: result.runId,
        source: args.source,
        day: result.day,
        replaced: result.replaced,
        imported: result.imported,
        keywords: result.keywords,
        skipped: result.skipped,
      },
    });
  }),
};

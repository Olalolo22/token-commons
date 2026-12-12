import { z } from "zod";

/**
 * The request body for creating a Take (`POST /api/takes`).
 *
 * Kept out of the route module so the rules can be exercised without a Next
 * request. A Take is not just an opinion: it must declare a stance and a
 * horizon, and it must name at least one condition that would prove it wrong —
 * otherwise it cannot be challenged on its own terms or scored against its own
 * claim (PRODUCT §4, BUILD_PLAN §6). An empty invalidation list is refused here
 * rather than stored and quietly rendered as "None declared."
 */
export const MAX_TAKE_EVENT_LINKS = 8;

export const TakeEventLinkInputSchema = z.object({
  eventId: z.string().trim().min(1, "eventId is required"),
  relationship: z.enum(["supports", "contradicts", "context"]).default("context"),
});

export const CreateTakeSchema = z.object({
  tokenId: z.string().min(1),
  title: z.string().trim().min(6).max(160),
  body: z.string().trim().min(40).max(8000),
  stance: z.enum(["bullish", "bearish", "neutral"]),
  horizonDays: z.number().int().min(1).max(365),
  invalidationConditions: z
    .array(z.string().trim().min(3).max(240))
    .min(1, "a Take must name at least one condition that would prove it wrong")
    .max(6),
  forecast: z
    .object({
      metric: z.string().trim().min(1).max(40),
      operator: z.enum([">", ">=", "<", "<=", "between"]),
      target: z.number().optional(),
      target_low: z.number().optional(),
      target_high: z.number().optional(),
      quote_unit: z.string().trim().min(1).max(12),
    })
    .nullable()
    .optional(),
  parentTakeId: z.string().nullable().optional(),
  /** A revision restates an existing Take; the prior version is preserved (PRODUCT §4). */
  versionOfTakeId: z.string().nullable().optional(),
  evidence: z
    .array(
      z.object({
        claim: z.string().trim().min(3).max(400),
        kind: z
          .enum(["market_metric", "onchain_metric", "external_source", "author_claim"])
          .default("market_metric"),
      }),
    )
    .max(8)
    .default([]),
  /** Sourced feed events this Take cites (many-to-many, same token, max 8; #18). */
  eventLinks: z
    .array(TakeEventLinkInputSchema)
    .max(
      MAX_TAKE_EVENT_LINKS,
      `at most ${MAX_TAKE_EVENT_LINKS} linked events are allowed`,
    )
    .default([]),
});

export type CreateTakePayload = z.infer<typeof CreateTakeSchema>;

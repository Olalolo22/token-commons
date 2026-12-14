import { z } from "zod";

/**
 * The agent's contract.
 *
 * A run is: stored snapshot -> bounded prompt -> strict JSON -> verified claims
 * -> a Take, or an explicit abstention. Every type here exists to make one of
 * those steps checkable instead of trusted.
 */

/** Fields an agent may cite. Anything else is rejected at verification. */
export const CITABLE_FIELDS = [
  "current_price",
  "market_cap",
  "market_cap_rank",
  "fully_diluted_valuation",
  "total_volume",
  "high_24h",
  "low_24h",
  "price_change_percentage_24h",
  "price_change_percentage_7d_in_currency",
  "circulating_supply",
  "total_supply",
  "max_supply",
  "ath",
  "ath_change_percentage",
] as const;

export type CitableField = (typeof CITABLE_FIELDS)[number];

const NumericFieldEnum = z.enum(CITABLE_FIELDS);

/**
 * What the model is allowed to say.
 *
 * Note the deliberate shapes:
 * - a forecast is an *expected move in percent*, never an absolute price. The
 *   server derives the absolute target from the snapshot price, so a target can
 *   never be a number the model invented.
 * - evidence entries name a snapshot field, not a number. The server renders the
 *   value from the snapshot, so the evidence text cannot drift from the data.
 */
export const ModelOutputSchema = z
  .object({
    decision: z.enum(["publish", "abstain"]),
    // Any non-empty reason is acceptable, and a reasoning model may write a
    // long, genuinely honest abstention: a tight cap turns that into a failed
    // run. Keep a generous ceiling rather than a prose-length limit.
    abstain_reason: z.string().trim().min(1).max(1500).optional(),
    confidence: z.number().min(0).max(1).optional(),
    take: z
      .object({
        title: z.string().trim().min(8).max(160),
        stance: z.enum(["bullish", "bearish", "neutral"]),
        horizon_days: z.number().int().min(1).max(90),
        thesis: z.string().trim().min(60).max(4000),
        invalidation_conditions: z.array(z.string().trim().min(5).max(240)).min(1).max(6),
        forecast: z
          .object({
            metric: z.literal("price_usd"),
            operator: z.enum([">=", "<="]),
            // A real model may forecast a small move; the only structural rule is
            // that a directional forecast is non-zero and not absurd.
            expected_move_pct: z.number().gt(0).max(60),
            quote_unit: z.literal("USD"),
          })
          .nullable(),
        evidence: z
          .array(
            z.object({
              field: NumericFieldEnum,
              note: z.string().trim().min(3).max(240),
            }),
          )
          .min(2)
          .max(6),
        linked_events: z
          .array(
            z.object({
              event_id: z.string().trim().min(1).max(80),
              relationship: z.enum(["supports", "contradicts", "context"]).default("context"),
            }),
          )
          .max(4)
          .optional(),
      })
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.decision === "abstain" && !v.abstain_reason) {
      ctx.addIssue({
        code: "custom",
        path: ["abstain_reason"],
        message: "an abstention must state why",
      });
    }
    if (v.decision === "publish" && !v.take) {
      ctx.addIssue({ code: "custom", path: ["take"], message: "a publish decision needs a take" });
    }
  });

export type ModelOutput = z.infer<typeof ModelOutputSchema>;

/** A verified evidence row, ready to store. */
export interface VerifiedEvidence {
  field: CitableField;
  value: number;
  note: string;
  claim: string;
}

/** A verified link to a sourced token event provided in the bounded context (#28, #18). */
export interface VerifiedLinkedEvent {
  eventId: string;
  relationship: "supports" | "contradicts" | "context";
  title: string;
  sourceProvider: string;
  sourceRef: string | null;
  sourceUrl: string | null;
  occurredAt: string | null;
  retrievedAt: string;
}

export interface VerificationProblem {
  code:
    | "unknown_field"
    | "non_numeric_field"
    | "unsupported_numeric"
    | "unsupported_url"
    | "unsupported_event"
    | "unknown_linked_event"
    | "missing_field"
    | "stance_forecast_mismatch"
    | "duplicate_evidence";
  detail: string;
}

export interface VerificationResult {
  ok: boolean;
  problems: VerificationProblem[];
  evidence: VerifiedEvidence[];
  linkedEvents: VerifiedLinkedEvent[];
  allowedNumbers: number[];
}

/** The request handed to an injectable model adapter. */
export interface ModelRequest {
  system: string;
  prompt: string;
  /** Snapshot values the model is allowed to use, for adapters that constrain decoding. */
  allowedNumbers: number[];
}

export interface ModelResponse {
  /** Raw text the adapter expects to parse as JSON. */
  text: string;
  /** Which adapter produced this, e.g. "deterministic-stub" or "openai:gpt-x". */
  adapter: string;
  latencyMs: number;
}

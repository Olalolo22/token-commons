import { z } from "zod";
import type { ChallengeEvidenceRef } from "./types";

/**
 * Challenge evidence references validation (PRODUCT §5; ARCHITECTURE §4; #17).
 *
 * Stricter than Take evidence:
 *   - Up to 6 evidence references shaped like Take evidence:
 *     `{ kind, claim, provider?, sourceRef?, sourceUrl?, observedAt? }`.
 *   - An `external_source` without a valid http(s) `sourceUrl` is refused.
 *   - A market assertion (`kind === "market_metric"` or a claim/body asserting
 *     a numeric price or market figure) MUST cite either a real stored snapshot
 *     id in `market_snapshots` (`sourceRef`) or a valid http(s) `sourceUrl`.
 *   - When `sourceRef` names a snapshot id, it is verified against storage; an
 *     invented snapshot id is refused rather than silently stored.
 */

export const MAX_CHALLENGE_EVIDENCE_REFS = 6;

export interface StoredSnapshotRef {
  id: string;
  token_id: string;
  provider: string;
  observed_at: Date | string | null;
  retrieved_at: Date | string;
}

export type SnapshotLookup = (id: string) => Promise<StoredSnapshotRef | undefined>;

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

const optionalTrimmedString = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => (s.length > 0 ? s : undefined))
    .nullable()
    .optional();

export const ChallengeEvidenceRefSchema = z.object({
  kind: z.enum(["market_metric", "onchain_metric", "external_source", "author_claim"]),
  claim: z.string().trim().min(3, "evidence claim must be at least 3 characters").max(400),
  provider: optionalTrimmedString(80),
  sourceRef: optionalTrimmedString(160),
  sourceUrl: optionalTrimmedString(500),
  observedAt: optionalTrimmedString(64),
});

export const CreateChallengeInputSchema = z.object({
  body: z.string().trim().min(2, "a challenge needs at least 2 characters").max(4000),
  evidenceRefs: z
    .array(ChallengeEvidenceRefSchema)
    .max(
      MAX_CHALLENGE_EVIDENCE_REFS,
      `at most ${MAX_CHALLENGE_EVIDENCE_REFS} evidence references are allowed`,
    )
    .default([]),
});

/** Detects an explicit numeric price / market-figure assertion. */
const NUMERIC_PRICE_ASSERTION_RE =
  /(?:\$\s*\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s*(?:usd|usdc|usdt|sol)\b|\b(?:price|trading\s+at|priced\s+at|ath|atl|market\s*cap|mcap|fdv|volume)\s*(?:is|was|at|of|hit|dropped\s+to|rose\s+to|below|above|>=|<=|>|<|=)?\s*\$?\d[\d,]*(?:\.\d+)?)/i;

/** Detects a market metric claim even if labelled under another evidence kind. */
const CLAIM_MARKET_ASSERTION_RE =
  /(?:\$\s*\d|\b\d[\d,]*(?:\.\d+)?\s*(?:usd|usdc|usdt|sol|%)\b|\b(?:price|market\s*cap|mcap|fdv|volume|ath|atl)\b)/i;

export function assertsPriceOrMarketFigure(text: string): boolean {
  return NUMERIC_PRICE_ASSERTION_RE.test(text);
}

export function isMarketAssertionRef(ref: Pick<ChallengeEvidenceRef, "kind" | "claim">): boolean {
  return ref.kind === "market_metric" || CLAIM_MARKET_ASSERTION_RE.test(ref.claim);
}

export type ValidateChallengeInputResult =
  | {
      ok: true;
      body: string;
      evidenceRefs: ChallengeEvidenceRef[];
    }
  | {
      ok: false;
      code:
        | "invalid_challenge"
        | "too_many_evidence_refs"
        | "external_source_missing_url"
        | "invalid_source_url"
        | "invalid_observed_at"
        | "market_assertion_missing_source"
        | "snapshot_not_found"
        | "price_assertion_missing_source";
      error: string;
    };

/**
 * Parse and strictly validate a challenge submission and its evidence refs.
 */
export async function validateChallengeInput(args: {
  payload: unknown;
  lookupSnapshot: SnapshotLookup;
}): Promise<ValidateChallengeInputResult> {
  if (
    args.payload &&
    typeof args.payload === "object" &&
    Array.isArray((args.payload as { evidenceRefs?: unknown }).evidenceRefs) &&
    ((args.payload as { evidenceRefs: unknown[] }).evidenceRefs.length > MAX_CHALLENGE_EVIDENCE_REFS)
  ) {
    return {
      ok: false,
      code: "too_many_evidence_refs",
      error: `at most ${MAX_CHALLENGE_EVIDENCE_REFS} evidence references are allowed`,
    };
  }

  const parsed = CreateChallengeInputSchema.safeParse(args.payload);
  if (!parsed.success) {
    return {
      ok: false,
      code: "invalid_challenge",
      error: parsed.error.issues[0]?.message ?? "invalid challenge payload",
    };
  }

  const normalized: ChallengeEvidenceRef[] = [];
  let hasSourcedMarketRef = false;

  for (let i = 0; i < parsed.data.evidenceRefs.length; i += 1) {
    const raw = parsed.data.evidenceRefs[i];
    const sourceUrl = raw.sourceUrl ?? null;
    const sourceRef = raw.sourceRef ?? null;
    let provider = raw.provider ?? null;
    let observedAt = raw.observedAt ?? null;

    if (sourceUrl !== null && !isValidHttpUrl(sourceUrl)) {
      return {
        ok: false,
        code: "invalid_source_url",
        error: `evidenceRefs[${i}].sourceUrl must be a valid http(s) URL`,
      };
    }

    if (observedAt !== null && Number.isNaN(Date.parse(observedAt))) {
      return {
        ok: false,
        code: "invalid_observed_at",
        error: `evidenceRefs[${i}].observedAt must be a valid ISO timestamp`,
      };
    }

    if (raw.kind === "external_source" && !sourceUrl) {
      return {
        ok: false,
        code: "external_source_missing_url",
        error: `evidenceRefs[${i}] is an external_source and must include a valid sourceUrl`,
      };
    }

    let resolvedSnapshot: StoredSnapshotRef | undefined;
    if (sourceRef && sourceRef.startsWith("snap_")) {
      resolvedSnapshot = await args.lookupSnapshot(sourceRef);
      if (!resolvedSnapshot) {
        return {
          ok: false,
          code: "snapshot_not_found",
          error: `evidenceRefs[${i}].sourceRef '${sourceRef}' does not match any stored market snapshot`,
        };
      }
      if (!provider) provider = resolvedSnapshot.provider;
      if (!observedAt) {
        const obs = resolvedSnapshot.observed_at ?? resolvedSnapshot.retrieved_at;
        observedAt = obs instanceof Date ? obs.toISOString() : obs;
      }
    }

    if (isMarketAssertionRef(raw)) {
      // A market assertion must cite a stored snapshot id or a valid URL.
      if (!resolvedSnapshot && !sourceUrl) {
        // Check whether a non-prefixed sourceRef actually resolves to a stored snapshot.
        if (sourceRef) {
          resolvedSnapshot = await args.lookupSnapshot(sourceRef);
          if (resolvedSnapshot) {
            if (!provider) provider = resolvedSnapshot.provider;
            if (!observedAt) {
              const obs = resolvedSnapshot.observed_at ?? resolvedSnapshot.retrieved_at;
              observedAt = obs instanceof Date ? obs.toISOString() : obs;
            }
          }
        }
        if (!resolvedSnapshot && !sourceUrl) {
          return {
            ok: false,
            code: "market_assertion_missing_source",
            error: `evidenceRefs[${i}] asserts a market figure and must cite a stored snapshot id (sourceRef) or a valid sourceUrl`,
          };
        }
      }
      hasSourcedMarketRef = true;
    } else if (resolvedSnapshot || sourceUrl) {
      hasSourcedMarketRef = true;
    }

    const clean: ChallengeEvidenceRef = {
      kind: raw.kind,
      claim: raw.claim,
    };
    if (provider) clean.provider = provider;
    if (sourceRef) clean.sourceRef = sourceRef;
    if (sourceUrl) clean.sourceUrl = sourceUrl;
    if (observedAt) clean.observedAt = observedAt;
    normalized.push(clean);
  }

  // Also refuse a challenge body that asserts a concrete price figure with no
  // sourced evidence reference attached.
  if (assertsPriceOrMarketFigure(parsed.data.body) && !hasSourcedMarketRef) {
    return {
      ok: false,
      code: "price_assertion_missing_source",
      error:
        "A challenge asserting a price or market figure must include an evidence reference citing a stored snapshot id (sourceRef) or a valid sourceUrl.",
    };
  }

  return {
    ok: true,
    body: parsed.data.body,
    evidenceRefs: normalized,
  };
}

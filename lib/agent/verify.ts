import type { BoundedSnapshot } from "./snapshot";
import type {
  CitableField,
  ModelOutput,
  VerificationProblem,
  VerificationResult,
  VerifiedEvidence,
} from "./types";

/**
 * Claim verification — the integrity core (D-010).
 *
 * A Take may state any number, but only if that number can be read off the
 * stored snapshot. Concretely, every numeral in the title, thesis, invalidation
 * conditions and evidence notes must be a correct rounding of a snapshot field
 * value. Anything else is rejected and the run does not publish.
 *
 * The evidence rows are rendered from the snapshot by this module, never taken
 * from model text, so an evidence line cannot disagree with the data it cites.
 */

const FIELD_LABEL: Record<CitableField, string> = {
  current_price: "price",
  market_cap: "market cap",
  market_cap_rank: "market cap rank",
  fully_diluted_valuation: "fully diluted valuation",
  total_volume: "24h volume",
  high_24h: "24h high",
  low_24h: "24h low",
  price_change_percentage_24h: "24h change",
  price_change_percentage_7d_in_currency: "7d change",
  circulating_supply: "circulating supply",
  total_supply: "total supply",
  max_supply: "max supply",
  ath: "all-time high",
  ath_change_percentage: "change from all-time high",
};

const UNIT: Partial<Record<CitableField, string>> = {
  current_price: "USD",
  market_cap: "USD",
  fully_diluted_valuation: "USD",
  total_volume: "USD",
  high_24h: "USD",
  low_24h: "USD",
  ath: "USD",
  price_change_percentage_24h: "%",
  price_change_percentage_7d_in_currency: "%",
  ath_change_percentage: "%",
};

/**
 * Time-window labels name a field, not a claim.
 *
 * Models write the window as "24h", "7d", but just as often as "24-hour",
 * "24 hours", "7-day", "the 7 days", "30-day". All of those are the same
 * structural label and none is a market quantity, so the bare numeral must not
 * be rejected as an unsupported claim. The unit alternation requires a real unit
 * word, so "24 of 30 tokens" is left alone.
 */
const WINDOW_TOKEN =
  /(?<![\w.])(?:1|7|14|24|30|90)[-–]?\s*(?:(?:trading|calendar|rolling|consecutive|straight)\s+)?(?:h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|month|months|y|yr|yrs|year|years|session|sessions)\b/gi;

/** A numeral, optionally signed, with thousands separators and a scale suffix. */
const NUMERAL = /-?\$?\d[\d,]*(?:\.\d+)?\s?[kmbt]?\b/gi;

const SCALE: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 };

/**
 * Words that assert a direction. A percentage change is negative in the
 * snapshot but a reader writes it as a magnitude plus a direction: "down 4.46%",
 * "12.76% below the all-time high". The verifier has to accept that, without
 * letting a bullish Take cite a decline as a gain — so the direction word is
 * checked against the sign of the field, never ignored.
 */
const NEG_DIRECTION =
  /\b(down|fell|fall|falling|dropped|drop|drops|declin\w*|decreas\w*|lower\w*|loss|losses|below|beneath|slid|slide|slipp\w*|sank|sink\w*|plung\w*|retreat\w*|tumbl\w*|negative|deteriorat\w*|weaken\w*|soften\w*|slacken\w*|erod\w*|fade\w*|shrink\w*|contract\w*|slump\w*)\b/gi;
const POS_DIRECTION =
  /\b(up|rose|rise|rises|rising|gained?|gains|higher|above|climb\w*|increas\w*|surge\w*|rall\w*|advanc\w*|positive|strengthen\w*|improv\w*|firm\w*|accelerat\w*)\b/gi;

/**
 * How far from a percentage a direction word still governs it. Financial prose
 * often puts the direction at the head of a clause ("Momentum deteriorated over
 * the week, with the figure reaching 12.7657%"), so allow a comfortable span.
 * The predicate is still direction-vs-sign, so a wider window cannot turn a
 * contradiction ("up X%" against a negative field) into an acceptance.
 */
const DIRECTION_WINDOW = 90;

/**
 * The precision the prompt prints field values at. A claim is allowed to be one
 * rounding step coarser than that, and no more: rounding a printed 4dp value to
 * 2dp is faithful, while slicing digits out of a number is arithmetic the agent
 * did not do and cannot cite.
 */
const PROMPT_DECIMALS = 4;

/** External claims the snapshot cannot support: the agent has no web access. */
const EVENT_VOCAB =
  /\b(listing|listed|delist\w*|partnership|partnered|airdrop|hack(?:ed)?|exploit(?:ed)?|acquisition|acquired|merger|announce[ds]?|unlock(?:ed|s)?|burn(?:ed)?|lawsuit|sec filing|etf approval)\b/i;

interface ParsedNumeral {
  raw: string;
  value: number;
  /** Half a unit in the last written place, after any k/m/b suffix. */
  tolerance: number;
  /** Direction asserted by nearby words: 1 up, -1 down, 0 none/ambiguous. */
  direction: 1 | -1 | 0;
}

function parseNumeral(raw: string): ParsedNumeral | null {
  const cleaned = raw.replace(/[\s,$]/g, "");
  const scaleMatch = /([kmbt])$/i.exec(cleaned);
  const scale = scaleMatch ? SCALE[scaleMatch[1].toLowerCase()] : 1;
  const body = scaleMatch ? cleaned.slice(0, -1) : cleaned;
  if (!body || !/\d/.test(body)) return null;
  const asNumber = Number(body);
  if (!Number.isFinite(asNumber)) return null;
  const decimals = /\.(\d+)/.exec(body)?.[1]?.length ?? 0;
  return {
    raw,
    value: asNumber * scale,
    tolerance:
      0.5 * Math.pow(10, -decimals) * scale + 0.5 * Math.pow(10, -PROMPT_DECIMALS) * scale,
    direction: 0,
  };
}

/**
 * Direction asserted by the words near a numeral.
 *
 * The nearest direction word within DIRECTION_WINDOW characters wins. "down
 * 4.46%", "4.46% decline", "79.8% below ATH" all read as negative; "up 2.1%"
 * reads positive. When nothing decides, the result is 0 (undirected).
 */
function directionNear(text: string, index: number): 1 | -1 | 0 {
  let best = { dist: Infinity, dir: 0 as 1 | -1 | 0 };
  for (const [src, dir] of [
    [NEG_DIRECTION, -1] as [RegExp, -1],
    [POS_DIRECTION, 1] as [RegExp, 1],
  ]) {
    const re = new RegExp(src.source, src.flags);
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      // Distance from the numeral to this word's span (0 if it overlaps).
      const dist = index < start ? start - index : index > end ? index - end : 0;
      if (dist < best.dist) best = { dist, dir };
    }
  }
  return best.dist <= DIRECTION_WINDOW ? best.dir : 0;
}

/**
 * Is `claim` a faithful rendering of `actual`?
 *
 * A claimed number is accepted when the true value rounds to it at the claimed
 * precision: "59.18" is fine for 59.18000001 and for 59.183; "$3.46B" is fine for
 * 3,460,749,776. A number that is merely near — or arithmetically derived from
 * the snapshot — is not accepted, because it cannot be read off the snapshot.
 *
 * Signed fields are special. A model writes a negative change as a magnitude
 * with a direction word ("down 4.46%" for -4.46293), so a bare magnitude is
 * accepted **only when the nearby direction agrees with the sign of the field**:
 * "down 4.46%" against -4.46293 passes, but "up 4.46%" against -4.46293 is a
 * lie and is rejected. Comparing magnitudes alone would let a bullish Take cite
 * a decline as a gain, which is the exact failure this verifier exists to stop.
 */
function matchesClaim(claim: ParsedNumeral, actual: number): boolean {
  // A little slack for float noise at the edge of a rounding step.
  const tol = claim.tolerance * 1.000001 + 1e-9;

  // Direct match: the same signed value (covers positive fields and any prose
  // that writes the sign explicitly, e.g. "-4.4629%").
  if (Math.abs(actual - claim.value) <= tol) return true;

  // Magnitude match for a signed field: only if the prose direction agrees.
  if (actual < 0 && claim.value >= 0 && Math.abs(actual + claim.value) <= tol) {
    return claim.direction === -1;
  }

  return false;
}

/** Collect numerals from free text, attaching percent-ness and nearby direction. */
function numeralsIn(text: string): ParsedNumeral[] {
  const out: ParsedNumeral[] = [];
  for (const m of text.matchAll(NUMERAL)) {
    const parsed = parseNumeral(m[0]);
    if (!parsed) continue;
    const index = m.index ?? 0;
    parsed.direction = directionNear(text, index);
    out.push(parsed);
  }
  return out;
}

function unsupportedIn(text: string, allowed: number[], extraAllowed: number[]): string[] {
  // Strip window labels before scanning, but keep the original for direction.
  const stripped = text.replace(WINDOW_TOKEN, " ");
  const pool = [...allowed, ...extraAllowed];
  return numeralsIn(stripped)
    .filter((n) => !pool.some((v) => matchesClaim(n, v)))
    .map((n) => n.raw.trim());
}

/** Render an evidence claim straight from the snapshot, so text cannot drift. */
export function renderEvidenceClaim(field: CitableField, value: number): string {
  const unit = UNIT[field];
  const label = FIELD_LABEL[field];
  let shown: string;
  if (unit === "%") {
    shown = `${value.toFixed(2)}%`;
  } else if (unit === "USD") {
    const abs = Math.abs(value);
    shown =
      abs >= 1e9
        ? `$${(value / 1e9).toFixed(2)}B`
        : abs >= 1e6
          ? `$${(value / 1e6).toFixed(2)}M`
          : abs >= 1
            ? `$${value.toFixed(2)}`
            : `$${value.toPrecision(4)}`;
  } else {
    shown = value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  return `${label} ${shown}`;
}

export interface VerifyContext {
  snapshot: BoundedSnapshot;
  /** Structural numbers that are not market facts, e.g. the declared horizon. */
  extraAllowed?: number[];
}

function groundedEventVocab(snapshot: BoundedSnapshot): Set<string> {
  const allowed = new Set<string>();
  const globalRe = new RegExp(EVENT_VOCAB.source, "gi");
  for (const ev of snapshot.events ?? []) {
    const corpus = `${ev.eventType} ${ev.title} ${ev.summary ?? ""}`;
    for (const m of corpus.matchAll(globalRe)) {
      allowed.add(m[0].toLowerCase());
    }
  }
  return allowed;
}

function collectAllowedNumbers(snapshot: BoundedSnapshot): number[] {
  const out = Object.values(snapshot.numbers).filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  const p = snapshot.profile;
  if (p) {
    for (const v of [
      p.athUsd,
      p.atlUsd,
      p.circulatingSupply,
      p.totalSupply,
      p.maxSupply,
      p.marketCapRank,
    ]) {
      if (typeof v === "number" && Number.isFinite(v)) out.push(v);
    }
  }
  for (const ev of snapshot.events ?? []) {
    const corpus = `${ev.title} ${ev.summary ?? ""}`;
    for (const n of numeralsIn(corpus)) {
      if (Number.isFinite(n.value)) out.push(n.value);
    }
  }
  return out;
}

export function verifyTake(
  output: ModelOutput,
  ctx: VerifyContext,
): VerificationResult {
  const problems: VerificationProblem[] = [];
  const evidence: VerifiedEvidence[] = [];
  const linkedEvents: VerificationResult["linkedEvents"] = [];
  const allowed = collectAllowedNumbers(ctx.snapshot);
  const extra = ctx.extraAllowed ?? [];
  const groundedEvents = groundedEventVocab(ctx.snapshot);
  const eventVocabGlobal = new RegExp(EVENT_VOCAB.source, "gi");

  const take = output.take;
  if (!take) {
    return { ok: problems.length === 0, problems, evidence, linkedEvents, allowedNumbers: allowed };
  }

  const proseSurfaces: { where: string; text: string }[] = [
    { where: "title", text: take.title },
    { where: "thesis", text: take.thesis },
    ...take.invalidation_conditions.map((c, i) => ({ where: `invalidation_conditions[${i}]`, text: c })),
    ...take.evidence.map((e, i) => ({ where: `evidence[${i}].note`, text: e.note })),
  ];

  for (const surface of proseSurfaces) {
    const bad = unsupportedIn(surface.text, allowed, extra);
    for (const raw of bad) {
      problems.push({
        code: "unsupported_numeric",
        detail: `${surface.where} states "${raw}", which is not a field value in snapshot ${ctx.snapshot.snapshotId}`,
      });
    }
    const url = /https?:\/\/\S+/i.exec(surface.text);
    if (url) {
      problems.push({
        code: "unsupported_url",
        detail: `${surface.where} cites ${url[0]}; the agent has no web access and may not invent a source`,
      });
    }
    for (const m of surface.text.matchAll(eventVocabGlobal)) {
      const word = m[0];
      if (!groundedEvents.has(word.toLowerCase())) {
        problems.push({
          code: "unsupported_event",
          detail: `${surface.where} claims a market event ("${word}"), which is not present in the snapshot or sourced events`,
        });
        break;
      }
    }
  }

  const seen = new Set<string>();
  for (const e of take.evidence) {
    const value = ctx.snapshot.numbers[e.field];
    if (value === undefined) {
      problems.push({
        code: "missing_field",
        detail: `evidence cites ${e.field}, which is absent from snapshot ${ctx.snapshot.snapshotId}`,
      });
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      problems.push({ code: "non_numeric_field", detail: `evidence cites ${e.field}, which is not numeric` });
      continue;
    }
    if (seen.has(e.field)) {
      problems.push({ code: "duplicate_evidence", detail: `evidence cites ${e.field} more than once` });
      continue;
    }
    seen.add(e.field);
    evidence.push({
      field: e.field,
      value,
      note: e.note,
      claim: renderEvidenceClaim(e.field, value),
    });
  }

  const eventsById = new Map((ctx.snapshot.events ?? []).map((ev) => [ev.id, ev]));
  const seenEventIds = new Set<string>();
  for (const link of take.linked_events ?? []) {
    const ev = eventsById.get(link.event_id);
    if (!ev) {
      problems.push({
        code: "unknown_linked_event",
        detail: `linked_events cites "${link.event_id}", which is not in the provided sourced events`,
      });
      continue;
    }
    if (seenEventIds.has(ev.id)) continue;
    seenEventIds.add(ev.id);
    linkedEvents.push({
      eventId: ev.id,
      relationship: link.relationship,
      title: ev.title,
      sourceProvider: ev.sourceProvider,
      sourceRef: ev.sourceRef,
      sourceUrl: ev.sourceUrl,
      occurredAt: ev.occurredAt,
      retrievedAt: ev.retrievedAt,
    });
  }

  if (take.forecast) {
    const directional =
      take.stance === "bullish" ? ">=" : take.stance === "bearish" ? "<=" : null;
    if (directional && take.forecast.operator !== directional) {
      problems.push({
        code: "stance_forecast_mismatch",
        detail: `a ${take.stance} stance must declare a "${directional}" forecast, not "${take.forecast.operator}"`,
      });
    }
    if (!directional) {
      problems.push({
        code: "stance_forecast_mismatch",
        detail: "a neutral stance may not carry a directional price forecast",
      });
    }
  }

  return { ok: problems.length === 0, problems, evidence, linkedEvents, allowedNumbers: allowed };
}

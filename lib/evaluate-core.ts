import type { ForecastSpec } from "./types";

/**
 * The decision core of outcome evaluation (#34, #24).
 *
 * Pure functions only: a forecast is validated, a value is compared, and a
 * horizon point is selected from a series. No database, no fetch, no env — so
 * the rules that decide a verdict can be tested with fixtures instead of a
 * running app, which is the only way these rules stay true.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/* ------------------------------------------------------------------ targets */

export type ForecastOperator = ForecastSpec["operator"];

export type ForecastRejectionReason =
  | "forecast_target_missing"
  | "forecast_bounds_invalid"
  | "forecast_operator_unknown";

/** A forecast compiled into a total predicate: every field a comparison needs. */
export interface ValidatedForecast {
  operator: ForecastOperator;
  /** Threshold for `>` `>=` `<` `<=`. */
  target: number | null;
  /** Lower bound for `between`. */
  targetLow: number | null;
  /** Upper bound for `between`. */
  targetHigh: number | null;
}

export type ForecastCheck =
  | { ok: true; forecast: ValidatedForecast }
  | { ok: false; reason: ForecastRejectionReason; detail: string };

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Reject a forecast that cannot be scored.
 *
 * `compare()` used to default a missing target to `Infinity`, so a targetless
 * `price_usd >` arrived at the comparison as `observed > Infinity` and was
 * stored as `not_met` — a verdict fabricated from a field the Take never
 * declared. A forecast with no target, one bound of `between`, or inverted
 * bounds is refused here and never reaches a comparison.
 */
export function validateForecastTarget(f: ForecastSpec): ForecastCheck {
  const op = f.operator;
  if (op === "between") {
    if (!isFiniteNumber(f.target_low) || !isFiniteNumber(f.target_high)) {
      return {
        ok: false,
        reason: "forecast_bounds_invalid",
        detail: "a 'between' forecast needs both a finite target_low and target_high",
      };
    }
    if (f.target_low > f.target_high) {
      return {
        ok: false,
        reason: "forecast_bounds_invalid",
        detail: `target_low (${f.target_low}) is above target_high (${f.target_high})`,
      };
    }
    return {
      ok: true,
      forecast: {
        operator: op,
        target: null,
        targetLow: f.target_low,
        targetHigh: f.target_high,
      },
    };
  }

  if (op === ">" || op === ">=" || op === "<" || op === "<=") {
    if (!isFiniteNumber(f.target)) {
      return {
        ok: false,
        reason: "forecast_target_missing",
        detail: `operator "${op}" needs a finite numeric target`,
      };
    }
    return { ok: true, forecast: { operator: op, target: f.target, targetLow: null, targetHigh: null } };
  }

  return {
    ok: false,
    reason: "forecast_operator_unknown",
    detail: `operator "${String(op)}" is not one of >, >=, <, <=, between`,
  };
}

/**
 * Compare a resolved value against a validated forecast.
 *
 * Total by construction: validation guarantees the bound the operator needs,
 * and the null guards below make that guarantee explicit rather than replacing
 * a missing target with infinity.
 */
export function compare(observed: number, f: ValidatedForecast): boolean {
  if (!Number.isFinite(observed)) return false;
  switch (f.operator) {
    case ">":
      return f.target !== null && observed > f.target;
    case ">=":
      return f.target !== null && observed >= f.target;
    case "<":
      return f.target !== null && observed < f.target;
    case "<=":
      return f.target !== null && observed <= f.target;
    case "between":
      return (
        f.targetLow !== null &&
        f.targetHigh !== null &&
        observed >= f.targetLow &&
        observed <= f.targetHigh
      );
  }
}

/** The stored `target` column: a range label for `between`, the threshold otherwise. */
export function targetLabel(forecast: ForecastSpec, f: ValidatedForecast): string {
  if (f.operator === "between") return `${f.targetLow}–${f.targetHigh} ${forecast.quote_unit}`;
  return `${f.operator} ${f.target} ${forecast.quote_unit}`;
}

/** Human-readable statement of what was scored, for `methodology_json`. */
export function describeComparison(forecast: ForecastSpec, f: ValidatedForecast): string {
  return `${forecast.metric} ${f.operator} ${targetLabel(forecast, f)}`;
}

/* ------------------------------------------------------------------ horizon */

export interface TimedValue {
  t: number;
  v: number | null;
}

/** A data point chosen to represent the horizon. */
export interface HorizonSelection {
  t: number;
  value: number;
  /** Signed distance from the declared horizon, in ms. Negative means before it. */
  driftMs: number;
  toleranceMs: number;
}

/** No point this far from the horizon is "at the horizon" — better no verdict. */
export const MIN_HORIZON_TOLERANCE_MS = 15 * 60_000;
export const MAX_HORIZON_TOLERANCE_MS = 36 * HOUR_MS;

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/**
 * The window requested from `/coins/{id}/market_chart/range` around the
 * horizon, sized from how far the horizon sits in the past.
 *
 * CoinGecko samples 5-minutely for a range inside the last 24h, hourly from
 * 1 to 90 days, and daily beyond that. Asking for several samples keeps a point
 * at or near the horizon even when the provider's buckets do not land on it.
 */
export function horizonWindowMs(ageMs: number): number {
  const age = Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0;
  if (age <= DAY_MS) return 6 * HOUR_MS;
  if (age <= 90 * DAY_MS) return 12 * HOUR_MS;
  return 7 * DAY_MS;
}

/** Median spacing between consecutive points, or null for fewer than two. */
export function seriesSpacing(points: TimedValue[]): number | null {
  const deltas: number[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const d = points[i].t - points[i - 1].t;
    if (Number.isFinite(d) && d > 0) deltas.push(d);
  }
  if (deltas.length === 0) return null;
  deltas.sort((a, b) => a - b);
  return deltas[Math.floor(deltas.length / 2)];
}

/**
 * How far from the horizon a sample may sit and still count.
 *
 * Scaled to the series' own resolution — 1.5 sample spacings — so an hourly
 * series tolerates 90 minutes and a daily series a day and a half, never more
 * than 36h. A floor of 15 minutes absorbs provider bucketing on fine-grained
 * intraday data without letting a coarser series hide a gap.
 */
export function horizonTolerance(spacingMs: number | null): number {
  if (spacingMs === null || !Number.isFinite(spacingMs) || spacingMs <= 0) {
    return MIN_HORIZON_TOLERANCE_MS;
  }
  return clamp(spacingMs * 1.5, MIN_HORIZON_TOLERANCE_MS, MAX_HORIZON_TOLERANCE_MS);
}

/**
 * The sample nearest the declared horizon, within tolerance.
 *
 * Points with no value are skipped rather than treated as 0. Equal distances
 * prefer the earlier sample: a verdict should rest on data the horizon had
 * already seen, not on data that arrived after it.
 */
export function selectHorizonPoint(
  points: TimedValue[],
  horizonMs: number,
  toleranceMs: number,
): HorizonSelection | null {
  let best: { t: number; value: number; distance: number } | null = null;
  for (const p of points) {
    if (!Number.isFinite(p.t)) continue;
    if (p.v === null || !Number.isFinite(p.v)) continue;
    const distance = Math.abs(p.t - horizonMs);
    if (distance > toleranceMs) continue;
    if (
      best === null ||
      distance < best.distance ||
      (distance === best.distance && p.t < best.t)
    ) {
      best = { t: p.t, value: p.v, distance };
    }
  }
  if (!best) return null;
  return {
    t: best.t,
    value: best.value,
    driftMs: best.t - horizonMs,
    toleranceMs,
  };
}

/* ------------------------------------------------------- horizon data source */

/**
 * Which endpoint supplies a metric's value at the horizon, and why.
 *
 * `/coins/{id}/market_chart/range` is used at every horizon length:
 *
 * - resolution: it returns 168 hourly points per 7 days, while `/ohlc` returns
 *   42 candles (~4h spacing) and, beyond a month, 4-day candles;
 * - coverage: it carries `prices`, `market_caps` and `total_volumes`, so a
 *   market-cap or volume Take is scored on its own metric instead of on price;
 * - long horizons: past 90 days both endpoints fall back to one point per day,
 *   so range is never coarser than OHLC.
 *
 * Metrics with no published series (rank, FDV, supply, 24h high/low) are read
 * from the stored `/coins/markets` snapshot nearest the horizon instead.
 */
export const HORIZON_SOURCE = {
  series: "coins_market_chart_range",
  snapshot: "stored_market_snapshot",
  snapshotToleranceMs: 12 * HOUR_MS,
} as const;

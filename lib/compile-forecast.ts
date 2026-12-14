import {
  metricDefinition,
  metricIds,
  type MetricDefinition,
  type MetricDirection,
  type MetricUnit,
} from "./metrics";
import { parseForecast, type ForecastSpec, type Stance } from "./types";

/**
 * Forecast compilation on write (#33) and stance-vs-predicate coherence (#35).
 *
 * - Compile on write: refuses uncompilable forecasts (unknown metric, unit
 *   mismatch, missing/inverted bounds, horizon outside metric availability)
 *   with a clear human reason surfaced as HTTP 422. Prose-only Takes
 *   (`forecast: null`) are never blocked and remain `not_evaluable`.
 * - Coherence on read: compares a Take's declared stance against its compiled
 *   predicate's metric direction + operator and returns `consistent`,
 *   `inconsistent`, or `unknown`. Advisory only — never blocks writes and never
 *   alters `direction(stance, action)` in `lib/trade-direction.ts`.
 */

export type ForecastOp = ForecastSpec["operator"];

export type CompileErrorCode =
  | "no_forecast"
  | "unknown_metric"
  | "unit_mismatch"
  | "missing_target"
  | "invalid_between_bounds"
  | "horizon_out_of_range";

export interface CompiledPredicate {
  metricId: string;
  metricLabel: string;
  field: string;
  unit: MetricUnit;
  direction: MetricDirection;
  operator: ForecastOp;
  target: number | null;
  targetLow: number | null;
  targetHigh: number | null;
  horizonDays: number | null;
  summary: string;
}

export type CompiledForecast =
  | {
      ok: true;
      metric: MetricDefinition;
      operator: ForecastOp;
      target: number | null;
      targetLow: number | null;
      targetHigh: number | null;
      horizonDays: number;
      predicate: CompiledPredicate;
    }
  | {
      ok: false;
      code: CompileErrorCode;
      reason: string;
      detail: string;
    };

/**
 * Maximum horizon (in days) supported for metrics that only measure a rolling
 * window rather than a point-in-time series. Long horizons on a 24h-only
 * metric cannot be honestly settled against that window (#33).
 */
const METRIC_MAX_HORIZON_DAYS: Partial<Record<string, number>> = {
  high_24h_usd: 30,
  low_24h_usd: 30,
  price_change_24h_pct: 30,
  price_change_7d_pct: 90,
};

const GLOBAL_MAX_HORIZON_DAYS = 365;

export function maxHorizonDaysForMetric(metricId: string): number {
  return METRIC_MAX_HORIZON_DAYS[metricId] ?? GLOBAL_MAX_HORIZON_DAYS;
}

function normalizeDeclaredUnit(raw: string): MetricUnit | null {
  const u = raw.trim().toUpperCase();
  if (u === "USD" || u === "$") return "USD";
  if (u === "PERCENT" || u === "PCT" || u === "%") return "PERCENT";
  if (u === "COUNT" || u === "RANK" || u === "TOKENS" || u === "UNITS") return "COUNT";
  return null;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n];
}

function suggestMetrics(raw: string, limit = 4): string[] {
  const needle = raw.trim().toLowerCase();
  const ids = metricIds();
  return [...ids]
    .sort((a, b) => {
      const aInc = a.includes(needle) || needle.includes(a) ? 0 : 1;
      const bInc = b.includes(needle) || needle.includes(b) ? 0 : 1;
      if (aInc !== bInc) return aInc - bInc;
      return levenshtein(needle, a) - levenshtein(needle, b);
    })
    .slice(0, limit);
}

function formatNumber(n: number, unit: MetricUnit): string {
  if (unit === "USD") {
    const abs = Math.abs(n);
    if (abs >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
    if (abs >= 1) return `$${n.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
    return `$${n}`;
  }
  if (unit === "PERCENT") return `${n}%`;
  return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

export function formatCompiledPredicate(p: {
  metricLabel: string;
  unit: MetricUnit;
  operator: ForecastOp;
  target: number | null;
  targetLow: number | null;
  targetHigh: number | null;
}): string {
  if (p.operator === "between" && p.targetLow !== null && p.targetHigh !== null) {
    return `${p.metricLabel} between ${formatNumber(p.targetLow, p.unit)} and ${formatNumber(p.targetHigh, p.unit)}`;
  }
  if (p.target !== null) {
    return `${p.metricLabel} ${p.operator} ${formatNumber(p.target, p.unit)}`;
  }
  return `${p.metricLabel} ${p.operator}`;
}

/**
 * Compile a declared `ForecastSpec` + `horizonDays` into an executable predicate
 * or return a structured rejection suitable for HTTP 422 (#33).
 */
export function compileForecast(
  spec: ForecastSpec | null,
  horizonDays: number,
): CompiledForecast {
  if (!spec) {
    return {
      ok: false,
      code: "no_forecast",
      reason: "no forecast declared",
      detail: "A Take with forecast: null is prose-only and resolves as not_evaluable.",
    };
  }

  // 1. Metric must exist in the registry.
  const def = metricDefinition(spec.metric);
  if (!def) {
    const closest = suggestMetrics(spec.metric);
    const allIds = metricIds();
    return {
      ok: false,
      code: "unknown_metric",
      reason: `unknown metric "${spec.metric}" — closest valid metrics: ${closest.join(", ")}`,
      detail: `Valid metric ids: ${allIds.join(", ")}`,
    };
  }

  // 2. Declared quote_unit must match the metric's unit.
  const declaredUnit = normalizeDeclaredUnit(spec.quote_unit ?? "");
  if (declaredUnit !== def.unit) {
    return {
      ok: false,
      code: "unit_mismatch",
      reason: `unit mismatch for "${def.id}": declared "${spec.quote_unit}", expected "${def.unit}"`,
      detail: `Metric "${def.id}" (${def.label}) is measured in ${def.unit}; change quote_unit to "${def.unit}".`,
    };
  }

  // 3 & 4. Operator bounds / target must be finite and well-formed.
  let target: number | null = null;
  let targetLow: number | null = null;
  let targetHigh: number | null = null;

  if (spec.operator === "between") {
    if (
      typeof spec.target_low !== "number" ||
      !Number.isFinite(spec.target_low) ||
      typeof spec.target_high !== "number" ||
      !Number.isFinite(spec.target_high)
    ) {
      return {
        ok: false,
        code: "invalid_between_bounds",
        reason: `a "between" forecast requires finite target_low and target_high bounds`,
        detail: "Provide both target_low and target_high with target_low <= target_high.",
      };
    }
    if (spec.target_low > spec.target_high) {
      return {
        ok: false,
        code: "invalid_between_bounds",
        reason: `inverted "between" bounds: target_low (${spec.target_low}) is greater than target_high (${spec.target_high})`,
        detail: "Swap or adjust target_low and target_high so target_low <= target_high.",
      };
    }
    targetLow = spec.target_low;
    targetHigh = spec.target_high;
  } else {
    if (typeof spec.target !== "number" || !Number.isFinite(spec.target)) {
      return {
        ok: false,
        code: "missing_target",
        reason: `forecast operator "${spec.operator}" requires a finite numeric target`,
        detail: `Provide a numeric "target" in ${def.unit} for "${def.id} ${spec.operator} <target>".`,
      };
    }
    target = spec.target;
  }

  // 5. Horizon must be within the metric's availability window.
  const maxDays = maxHorizonDaysForMetric(def.id);
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > maxDays) {
    return {
      ok: false,
      code: "horizon_out_of_range",
      reason: `horizon of ${horizonDays} days is outside "${def.id}" availability (1–${maxDays} days)`,
      detail: `Metric "${def.id}" can only be compiled for horizons between 1 and ${maxDays} days.`,
    };
  }

  const predicate: CompiledPredicate = {
    metricId: def.id,
    metricLabel: def.label,
    field: String(def.field),
    unit: def.unit,
    direction: def.direction,
    operator: spec.operator,
    target,
    targetLow,
    targetHigh,
    horizonDays,
    summary: formatCompiledPredicate({
      metricLabel: def.label,
      unit: def.unit,
      operator: spec.operator,
      target,
      targetLow,
      targetHigh,
    }),
  };

  return {
    ok: true,
    metric: def,
    operator: spec.operator,
    target,
    targetLow,
    targetHigh,
    horizonDays,
    predicate,
  };
}

/* ------------------------------------------- stance vs predicate coherence */

export type StanceConsistency = "consistent" | "inconsistent" | "unknown";

/**
 * Check whether a Take's stance agrees with the direction implied by its
 * compiled predicate (#35).
 *
 * Derived strictly from the metric's `direction` (`higher_is_bullish` |
 * `lower_is_bullish` | `neutral`) and the operator (`>` / `>=` / `<` / `<=`).
 * Advisory only — never blocks writes and never changes `direction(stance, action)`.
 */
export function consistency(
  compiled: CompiledForecast | CompiledPredicate | null,
  stance: Stance,
): StanceConsistency {
  if (stance === "neutral" || !compiled) return "unknown";

  let direction: MetricDirection;
  let operator: ForecastOp;

  if ("ok" in compiled) {
    if (!compiled.ok) return "unknown";
    direction = compiled.metric.direction;
    operator = compiled.operator;
  } else {
    direction = compiled.direction;
    operator = compiled.operator;
  }

  if (direction === "neutral" || operator === "between") return "unknown";

  const isUpOp = operator === ">" || operator === ">=";
  const isDownOp = operator === "<" || operator === "<=";
  if (!isUpOp && !isDownOp) return "unknown";

  const predicateIsBullish =
    (direction === "higher_is_bullish" && isUpOp) ||
    (direction === "lower_is_bullish" && isDownOp);
  const stanceIsBullish = stance === "bullish";

  return predicateIsBullish === stanceIsBullish ? "consistent" : "inconsistent";
}

export function parseCompiledPredicate(raw: unknown): CompiledPredicate | null {
  if (!raw) return null;
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const r = obj as Record<string, unknown>;
  if (
    typeof r.metricId !== "string" ||
    typeof r.metricLabel !== "string" ||
    typeof r.field !== "string" ||
    typeof r.unit !== "string" ||
    typeof r.direction !== "string" ||
    typeof r.operator !== "string"
  ) {
    return null;
  }
  return {
    metricId: r.metricId,
    metricLabel: r.metricLabel,
    field: r.field,
    unit: r.unit as MetricUnit,
    direction: r.direction as MetricDirection,
    operator: r.operator as ForecastOp,
    target: typeof r.target === "number" ? r.target : null,
    targetLow: typeof r.targetLow === "number" ? r.targetLow : null,
    targetHigh: typeof r.targetHigh === "number" ? r.targetHigh : null,
    horizonDays: typeof r.horizonDays === "number" ? r.horizonDays : null,
    summary:
      typeof r.summary === "string"
        ? r.summary
        : formatCompiledPredicate({
            metricLabel: r.metricLabel,
            unit: r.unit as MetricUnit,
            operator: r.operator as ForecastOp,
            target: typeof r.target === "number" ? r.target : null,
            targetLow: typeof r.targetLow === "number" ? r.targetLow : null,
            targetHigh: typeof r.targetHigh === "number" ? r.targetHigh : null,
          }),
  };
}

export interface TakePredicateRead {
  compiledForecast: CompiledPredicate | null;
  stanceConsistency: StanceConsistency;
  consistencyWarning: string | null;
}

/**
 * Compute compiled predicate + advisory stance consistency on read (#35).
 *
 * Prefers the stored `forecast_compiled_json`; falls back to compiling
 * `forecast_spec_json` on the fly for Takes created before #33 landed.
 */
export function resolveTakePredicateRead(take: {
  stance: Stance;
  forecast_spec_json: unknown;
  forecast_compiled_json?: unknown;
  horizon_at?: string | null;
  created_at?: string | null;
}): TakePredicateRead {
  let predicate = parseCompiledPredicate(take.forecast_compiled_json);

  if (!predicate && take.forecast_spec_json) {
    const spec = parseForecast(take.forecast_spec_json);
    if (spec) {
      let horizonDays = 14;
      if (take.horizon_at && take.created_at) {
        const diffDays = Math.round(
          (Date.parse(take.horizon_at) - Date.parse(take.created_at)) / 86_400_000,
        );
        if (Number.isFinite(diffDays) && diffDays >= 1) {
          horizonDays = Math.min(365, diffDays);
        }
      }
      const compiled = compileForecast(spec, horizonDays);
      if (compiled.ok) predicate = compiled.predicate;
    }
  }

  const stanceConsistency = consistency(predicate, take.stance);
  const consistencyWarning =
    stanceConsistency === "inconsistent" && predicate
      ? `Declared stance (${take.stance}) disagrees with compiled predicate (${predicate.summary}).`
      : null;

  return {
    compiledForecast: predicate,
    stanceConsistency,
    consistencyWarning,
  };
}

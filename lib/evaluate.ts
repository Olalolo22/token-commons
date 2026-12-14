import { fetchMarketChartRange, type MarketChartRange } from "./coingecko";
import { execute, nowIso } from "./db";
import { getSnapshot, getTake, getTokenById, parseJsonColumn, snapshotNearest, upsertEvaluation } from "./repo";
import { parseForecast, type ForecastSpec } from "./types";
import {
  HORIZON_SOURCE,
  compare,
  describeComparison,
  horizonTolerance,
  horizonWindowMs,
  selectHorizonPoint,
  seriesSpacing,
  targetLabel,
  validateForecastTarget,
  type HorizonSelection,
  type TimedValue,
} from "./evaluate-core";
import {
  metricDefinition,
  metricProvenance,
  readMetric,
  type MetricDefinition,
  type SeriesKey,
} from "./metrics";

/**
 * Outcome evaluation.
 *
 * A Take is evaluated only after its declared horizon. The verdict is the
 * Take's own declared forecast — its named metric at its declared threshold —
 * scored against data *at the horizon*, never against a spot read taken at
 * evaluation time and never from popularity.
 *
 * Two rules keep the stored row true:
 *   - the metric the Take named is the metric that is read, resolved through
 *     the registry in `lib/metrics.ts`; an unreadable metric is inconclusive,
 *     never a price fallback (#34);
 *   - the value scored is the one at the horizon, from a history series or the
 *     snapshot nearest it; no point at the horizon is inconclusive, never a
 *     spot substitute (#24).
 *
 * A Take with no measurable forecast is `not_evaluable`, not a guessed target,
 * and a forecast with no usable threshold is rejected before any comparison.
 */

export const POLICY_VERSION = "tc-eval-2";

export type EvalResult = "met" | "not_met" | "inconclusive" | "not_evaluable";

export interface EvalSummary {
  takeId: string;
  result: EvalResult;
  reason: string;
  /** True when the Take's forecast cannot be compiled into a predicate (route answers 422). */
  rejected?: boolean;
}

export async function evaluateTake(takeId: string): Promise<EvalSummary> {
  const take = await getTake(takeId);
  if (!take) return { takeId, result: "not_evaluable", reason: "take_not_found" };

  const now = Date.now();
  const horizon = new Date(take.horizon_at).getTime();
  if (Number.isNaN(horizon)) {
    return { takeId, result: "not_evaluable", reason: "invalid_horizon" };
  }
  if (now < horizon) {
    // Not yet due: record nothing. Evaluation is only meaningful after the horizon.
    return { takeId, result: "inconclusive", reason: "horizon_not_reached" };
  }

  const forecast = parseForecast(take.forecast_spec_json);
  if (!forecast) {
    await upsertEvaluation({
      take_id: takeId,
      evaluation_policy_version: POLICY_VERSION,
      baseline_snapshot_id: take.baseline_snapshot_id,
      evaluation_snapshot_id: null,
      metric: null,
      operator: null,
      target: null,
      baseline_value: null,
      observed_value: null,
      result: "not_evaluable",
      methodology_json: JSON.stringify({
        policy: POLICY_VERSION,
        horizon_at: new Date(horizon).toISOString(),
        note: "No structured forecast_spec was declared, so no numeric outcome can be asserted. Argument quality is a separate signal.",
      }),
    });
    await execute("UPDATE takes SET status = 'resolved' WHERE id = $1", [takeId]);
    return { takeId, result: "not_evaluable", reason: "no_forecast_spec" };
  }

  const def = metricDefinition(forecast.metric);
  if (!def) {
    // No price fallback: a metric nobody can read is a claim nobody can score.
    return await recordInconclusive(takeId, take.baseline_snapshot_id, forecast, "metric_unavailable", {
      detail: `metric "${forecast.metric}" is not in the registry, so no field can be read for it`,
    });
  }

  const check = validateForecastTarget(forecast);
  if (!check.ok) {
    await upsertEvaluation({
      take_id: takeId,
      evaluation_policy_version: POLICY_VERSION,
      baseline_snapshot_id: take.baseline_snapshot_id,
      evaluation_snapshot_id: null,
      metric: def.id,
      operator: forecast.operator,
      target: null,
      baseline_value: null,
      observed_value: null,
      result: "not_evaluable",
      methodology_json: JSON.stringify({
        policy: POLICY_VERSION,
        metric: def.id,
        field_path: metricProvenance(def).field_path,
        horizon_at: new Date(horizon).toISOString(),
        reason: check.reason,
        detail: check.detail,
        note: "The forecast does not compile into a predicate with a threshold, so there is nothing to compare. No verdict was written.",
      }),
    });
    await execute("UPDATE takes SET status = 'resolved' WHERE id = $1", [takeId]);
    return { takeId, result: "not_evaluable", reason: check.reason, rejected: true };
  }
  const validated = check.forecast;

  const baselineSnap = await getSnapshot(take.baseline_snapshot_id);
  const baselineRead = readMetric(
    baselineSnap ? parseJsonColumn(baselineSnap.payload_json) : null,
    def.id,
  );
  if (!("value" in baselineRead)) {
    return await recordInconclusive(takeId, take.baseline_snapshot_id, forecast, "metric_unavailable", {
      detail: `baseline: ${baselineRead.unavailable}`,
      extra: {
        metric: def.id,
        field_path: metricProvenance(def).field_path,
        horizon_at: new Date(horizon).toISOString(),
        baseline_snapshot_id: take.baseline_snapshot_id,
      },
    });
  }

  const token = await getTokenById(take.token_id);

  if (!token?.coingecko_id) {
    return { takeId, result: "not_evaluable", reason: "token_has_no_coingecko_id" };
  }

  const observed = await readAtHorizon(def, token.id, token.coingecko_id, horizon, now);
  if (!observed.ok) {
    return await recordInconclusive(takeId, take.baseline_snapshot_id, forecast, observed.reason, {
      detail: observed.detail,
      extra: {
        metric: def.id,
        field_path: metricProvenance(def).field_path,
        horizon_at: new Date(horizon).toISOString(),
        baseline_value: baselineRead.value,
        sources_tried: observed.sourcesTried,
      },
    });
  }

  const met = compare(observed.value, validated);
  const result: "met" | "not_met" = met ? "met" : "not_met";
  const provenance = metricProvenance(def);

  await upsertEvaluation({
    take_id: takeId,
    evaluation_policy_version: POLICY_VERSION,
    baseline_snapshot_id: take.baseline_snapshot_id,
    evaluation_snapshot_id: observed.snapshotId,
    metric: def.id,
    operator: forecast.operator,
    target: targetLabel(forecast, validated),
    baseline_value: baselineRead.value,
    observed_value: observed.value,
    result,
    methodology_json: JSON.stringify({
      policy: POLICY_VERSION,
      metric: def.id,
      field_path: provenance.field_path,
      unit: provenance.unit,
      direction: provenance.direction,
      quote_unit: forecast.quote_unit,
      comparison: describeComparison(forecast, validated),
      horizon_at: new Date(horizon).toISOString(),
      baseline: {
        value: baselineRead.value,
        snapshot_id: take.baseline_snapshot_id,
        retrieved_at: baselineSnap?.retrieved_at ?? null,
        provider_observed_at: baselineSnap?.observed_at ?? null,
        endpoint: baselineSnap?.source_endpoint ?? null,
      },
      observed: {
        value: observed.value,
        at: new Date(observed.selection.t).toISOString(),
        drift_ms: observed.selection.driftMs,
        tolerance_ms: observed.selection.toleranceMs,
        source: observed.source,
        endpoint: observed.endpoint,
        series_key: observed.seriesKey,
        window: observed.window,
        snapshot_id: observed.snapshotId,
        snapshot_provider_observed_at: observed.snapshotObservedAt,
        series_spacing_ms: observed.spacingMs,
      },
      evaluated_at: nowIso(),
      note: "Evaluated against the Take's own declared metric and threshold at its declared horizon. Endorsement count and support amount are not inputs to this result.",
    }),
  });

  await execute("UPDATE takes SET status = 'resolved' WHERE id = $1", [takeId]);
  return { takeId, result, reason: "evaluated" };
}

/**
 * Record an inconclusive row and leave the Take unresolved.
 *
 * `metric_unavailable` and `no_horizon_data` are conditions to retry, not
 * verdicts: the result column says `inconclusive`, both values stay null, and
 * the Take stays open.
 */
async function recordInconclusive(
  takeId: string,
  baselineSnapshotId: string | null,
  forecast: ForecastSpec,
  reason: "metric_unavailable" | "no_horizon_data" | "horizon_source_error",
  detail: { detail: string; extra?: Record<string, unknown> },
): Promise<EvalSummary> {
  await upsertEvaluation({
    take_id: takeId,
    evaluation_policy_version: POLICY_VERSION,
    baseline_snapshot_id: baselineSnapshotId,
    evaluation_snapshot_id: null,
    metric: forecast.metric,
    operator: forecast.operator,
    target: null,
    baseline_value: null,
    observed_value: null,
    result: "inconclusive",
    methodology_json: JSON.stringify({
      policy: POLICY_VERSION,
      reason,
      detail: detail.detail,
      ...detail.extra,
      note: "No verdict is recorded when the declared metric or horizon data cannot be resolved. The Take stays open for a retry.",
    }),
  });
  return { takeId, result: "inconclusive", reason };
}

/* ------------------------------------------------------------- horizon read */

type HorizonRead =
  | {
      ok: true;
      value: number;
      selection: HorizonSelection;
      source: typeof HORIZON_SOURCE.series | typeof HORIZON_SOURCE.snapshot;
      endpoint: string;
      seriesKey: SeriesKey | null;
      window: { from: string; to: string } | null;
      snapshotId: string | null;
      snapshotObservedAt: string | null;
      spacingMs: number | null;
    }
  | {
      ok: false;
      reason: "no_horizon_data" | "horizon_source_error";
      detail: string;
      sourcesTried: string[];
    };

function toTimed(points: [number, number][] | undefined): TimedValue[] {
  return (points ?? []).map(([t, v]) => ({ t, v: typeof v === "number" ? v : null }));
}

/**
 * Resolve the declared metric at the declared horizon.
 *
 * The history series is tried first because it is sampled at the moment the
 * horizon names. Metrics with no published series fall back to the stored
 * snapshot nearest the horizon. If neither yields a value inside tolerance the
 * answer is "no data", never today's spot reading.
 */
async function readAtHorizon(
  def: MetricDefinition,
  tokenId: string,
  coingeckoId: string,
  horizonMs: number,
  nowMs: number,
): Promise<HorizonRead> {
  const tried: string[] = [];
  let errored = false;
  let cleanMiss = false;

  if (def.series) {
    const windowMs = horizonWindowMs(nowMs - horizonMs);
    const fromMs = horizonMs - windowMs;
    const toMs = Math.min(horizonMs + windowMs, nowMs);
    const endpoint = `/coins/${encodeURIComponent(coingeckoId)}/market_chart/range?vs_currency=usd&from=${Math.floor(fromMs / 1000)}&to=${Math.floor(toMs / 1000)}`;
    try {
      const range = await fetchMarketChartRange(coingeckoId, fromMs, toMs);
      const points = toTimed(range[def.series as keyof MarketChartRange]);
      const spacing = seriesSpacing(points);
      const tolerance = horizonTolerance(spacing);
      const selection = selectHorizonPoint(points, horizonMs, tolerance);
      tried.push(`${endpoint} -> ${points.length} ${def.series} points`);
      cleanMiss = true;
      if (selection) {
        return {
          ok: true,
          value: selection.value,
          selection,
          source: HORIZON_SOURCE.series,
          endpoint,
          seriesKey: def.series,
          window: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() },
          snapshotId: null,
          snapshotObservedAt: null,
          spacingMs: spacing,
        };
      }
    } catch (err) {
      errored = true;
      tried.push(`${endpoint} -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  try {
    const snap = await snapshotNearest(
      tokenId,
      new Date(horizonMs).toISOString(),
      HORIZON_SOURCE.snapshotToleranceMs,
    );
    if (!snap) {
      cleanMiss = true;
      tried.push("stored snapshots -> none within tolerance of the horizon");
    } else {
      const read = readMetric(parseJsonColumn(snap.payload_json), def.id);
      if ("value" in read) {
        const at = new Date(snap.retrieved_at).getTime();
        return {
          ok: true,
          value: read.value,
          selection: {
            t: at,
            value: read.value,
            driftMs: at - horizonMs,
            toleranceMs: HORIZON_SOURCE.snapshotToleranceMs,
          },
          source: HORIZON_SOURCE.snapshot,
          endpoint: snap.source_endpoint,
          seriesKey: null,
          window: null,
          snapshotId: snap.id,
          snapshotObservedAt: snap.observed_at,
          spacingMs: null,
        };
      }
      cleanMiss = true;
      tried.push(`stored snapshot ${snap.id} -> ${read.unavailable}`);
    }
  } catch (err) {
    errored = true;
    tried.push(`stored snapshots -> ${err instanceof Error ? err.message : String(err)}`);
  }

  const reason = errored && !cleanMiss ? "horizon_source_error" : "no_horizon_data";
  return {
    ok: false,
    reason,
    detail: tried.join("; "),
    sourcesTried: tried,
  };
}

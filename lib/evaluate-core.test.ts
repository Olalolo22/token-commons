import assert from "node:assert/strict";
import { test } from "node:test";
import type { MarketSnapshotPayload } from "./coingecko";
import {
  HORIZON_SOURCE,
  MAX_HORIZON_TOLERANCE_MS,
  MIN_HORIZON_TOLERANCE_MS,
  compare,
  horizonTolerance,
  horizonWindowMs,
  selectHorizonPoint,
  seriesSpacing,
  validateForecastTarget,
} from "./evaluate-core";
import { readMetric } from "./metrics";
import type { ForecastSpec } from "./types";

/**
 * The evaluation decision core (#34, #24).
 *
 * Three failures are reproduced here from the live app:
 *   - a `market_cap_usd >= 100` Take on a 671M token scored `not_met` because
 *     the evaluator compared the price (0.2022) and still named the metric
 *     market cap on the row;
 *   - a targetless `>` defaulted to `observed > Infinity`, so `not_met` was a
 *     verdict fabricated from a missing field;
 *   - the sweep read spot at evaluation time instead of the value at the
 *     declared horizon.
 */

const HOUR = 3_600_000;
const DAY = 86_400_000;

const JUP: MarketSnapshotPayload = {
  id: "jupiter-exchange-solana",
  symbol: "jup",
  name: "Jupiter",
  current_price: 0.2022178530239514,
  market_cap: 671_849_135,
  market_cap_rank: 71,
  fully_diluted_valuation: 1_011_000_000,
  total_volume: 43_512_000,
  high_24h: 0.2091,
  low_24h: 0.1982,
  price_change_percentage_24h: -1.4,
  price_change_percentage_7d_in_currency: 3.2,
  circulating_supply: 3_322_000_000,
  total_supply: 6_999_000_000,
  max_supply: null,
  ath: 2.13,
  ath_change_percentage: -90.5,
  last_updated: "2026-12-13T23:55:00.000Z",
};

function forecast(over: Partial<ForecastSpec>): ForecastSpec {
  return { metric: "price_usd", operator: ">=", quote_unit: "USD", ...over };
}

/* ------------------------------------------------------------ metric #34 */

test("a market_cap_usd >= 100 Take on a 671M token is met, not scored on price", () => {
  const f = forecast({ metric: "market_cap_usd", operator: ">=", target: 100 });
  const check = validateForecastTarget(f);
  assert.ok(check.ok);

  const read = readMetric(JUP, f.metric);
  assert.ok("value" in read);
  assert.equal(read.value, 671_849_135);
  assert.equal(compare(read.value, check.forecast), true);

  // The price at the same payload — what the old evaluator compared — is 0.2022.
  const price = readMetric(JUP, "price_usd");
  assert.ok("value" in price);
  assert.equal(compare(price.value, check.forecast), false);
});

test("a volume_24h_usd Take is scored on volume, not price", () => {
  const f = forecast({ metric: "volume_24h_usd", operator: ">=", target: 10_000_000 });
  const check = validateForecastTarget(f);
  assert.ok(check.ok);
  const volume = readMetric(JUP, f.metric);
  const price = readMetric(JUP, "price_usd");
  assert.ok("value" in volume && "value" in price);
  assert.equal(compare(volume.value, check.forecast), true);
  assert.equal(compare(price.value, check.forecast), false);
});

test("an unreadable metric resolves to unavailable, so no comparison can be made", () => {
  const read = readMetric({ ...JUP, market_cap: null }, "market_cap_usd");
  assert.ok("unavailable" in read);
  // The caller must treat this as inconclusive; there is no number to compare.
  assert.equal("value" in read, false);
});

/* --------------------------------------------------------------- targets */

test("a targetless comparison operator is rejected, not scored not_met", () => {
  for (const operator of [">", ">=", "<", "<="] as const) {
    const check = validateForecastTarget(forecast({ operator }));
    assert.equal(check.ok, false);
    if (check.ok) continue;
    assert.equal(check.reason, "forecast_target_missing");
  }
});

test("a non-finite target is rejected", () => {
  for (const target of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const check = validateForecastTarget(forecast({ operator: ">", target }));
    assert.equal(check.ok, false);
    if (check.ok) continue;
    assert.equal(check.reason, "forecast_target_missing");
  }
});

test("a between forecast with one bound or inverted bounds is rejected", () => {
  const oneBound = validateForecastTarget(forecast({ operator: "between", target_low: 1 }));
  assert.equal(oneBound.ok, false);
  if (!oneBound.ok) assert.equal(oneBound.reason, "forecast_bounds_invalid");

  const inverted = validateForecastTarget(
    forecast({ operator: "between", target_low: 5, target_high: 1 }),
  );
  assert.equal(inverted.ok, false);
  if (!inverted.ok) assert.equal(inverted.reason, "forecast_bounds_invalid");
});

test("a well-formed between forecast compiles", () => {
  const check = validateForecastTarget(
    forecast({ operator: "between", target_low: 0.2, target_high: 0.3 }),
  );
  assert.ok(check.ok);
  assert.equal(compare(0.2, check.forecast), true);
  assert.equal(compare(0.3, check.forecast), true);
  assert.equal(compare(0.31, check.forecast), false);
  assert.equal(compare(0.19, check.forecast), false);
});

test("an unknown operator is rejected", () => {
  const check = validateForecastTarget(forecast({ operator: "~" as ForecastSpec["operator"], target: 1 }));
  assert.equal(check.ok, false);
  if (!check.ok) assert.equal(check.reason, "forecast_operator_unknown");
});

test("comparisons are sharp at the threshold", () => {
  const gt = validateForecastTarget(forecast({ operator: ">", target: 100 }));
  const gte = validateForecastTarget(forecast({ operator: ">=", target: 100 }));
  assert.ok(gt.ok && gte.ok);
  assert.equal(compare(100, gt.forecast), false);
  assert.equal(compare(100, gte.forecast), true);
  assert.equal(compare(Number.NaN, gte.forecast), false);
});

/* --------------------------------------------------------------- horizon */

const H = Date.parse("2026-12-10T00:00:00.000Z");

test("the sample at the horizon is selected", () => {
  const points = [
    { t: H - HOUR, v: 1 },
    { t: H, v: 2 },
    { t: H + HOUR, v: 3 },
  ];
  const sel = selectHorizonPoint(points, H, horizonTolerance(HOUR));
  assert.ok(sel);
  assert.equal(sel.value, 2);
  assert.equal(sel.t, H);
  assert.equal(sel.driftMs, 0);
});

test("a spot reading far from the horizon is never chosen", () => {
  // Only a point five hours after the horizon exists: no verdict, not that point.
  const points = [{ t: H + 5 * HOUR, v: 2 }];
  assert.equal(selectHorizonPoint(points, H, horizonTolerance(HOUR)), null);
  assert.equal(selectHorizonPoint([], H, horizonTolerance(HOUR)), null);
});

test("a missing value is skipped, never read as zero", () => {
  const points = [
    { t: H, v: null },
    { t: H - 30 * 60_000, v: 7 },
    { t: H + 30 * 60_000, v: 9 },
  ];
  const sel = selectHorizonPoint(points, H, horizonTolerance(HOUR));
  assert.ok(sel);
  assert.equal(sel.value, 7);
  assert.equal(selectHorizonPoint([{ t: H, v: null }], H, HOUR), null);
});

test("equidistant samples prefer the one the horizon had already seen", () => {
  const points = [
    { t: H - 30 * 60_000, v: 1 },
    { t: H + 30 * 60_000, v: 3 },
  ];
  const sel = selectHorizonPoint(points, H, horizonTolerance(HOUR));
  assert.ok(sel);
  assert.equal(sel.value, 1);
  assert.equal(sel.t, H - 30 * 60_000);
  assert.equal(sel.driftMs, -30 * 60_000);
});

test("spacing is the median gap, and tolerance follows it", () => {
  assert.equal(seriesSpacing([]), null);
  assert.equal(seriesSpacing([{ t: H, v: 1 }]), null);
  assert.equal(seriesSpacing([{ t: 0, v: 1 }, { t: HOUR, v: 1 }, { t: 2 * HOUR, v: 1 }]), HOUR);

  assert.equal(horizonTolerance(null), MIN_HORIZON_TOLERANCE_MS);
  assert.equal(horizonTolerance(5 * 60_000), MIN_HORIZON_TOLERANCE_MS);
  assert.equal(horizonTolerance(HOUR), 1.5 * HOUR);
  assert.equal(horizonTolerance(7 * DAY), MAX_HORIZON_TOLERANCE_MS);
});

test("the requested window widens as the horizon recedes", () => {
  assert.equal(horizonWindowMs(0), 6 * HOUR);
  assert.equal(horizonWindowMs(12 * HOUR), 6 * HOUR);
  assert.equal(horizonWindowMs(30 * DAY), 12 * HOUR);
  assert.equal(horizonWindowMs(200 * DAY), 7 * DAY);
});

test("the horizon source is a named endpoint, not a spot read", () => {
  assert.equal(HORIZON_SOURCE.series, "coins_market_chart_range");
  assert.equal(HORIZON_SOURCE.snapshot, "stored_market_snapshot");
  assert.equal(HORIZON_SOURCE.snapshotToleranceMs, 12 * HOUR);
});

test("a series point at the horizon scores the metric, not the price", () => {
  // A 7-day market-cap series: 168 hourly points ending at the horizon.
  const points = Array.from({ length: 168 }, (_, i) => ({
    t: H - 167 * HOUR + i * HOUR,
    v: 500_000_000 + i * 1_000_000,
  }));
  const sel = selectHorizonPoint(points, H, horizonTolerance(seriesSpacing(points)));
  assert.ok(sel);
  const check = validateForecastTarget(forecast({ metric: "market_cap_usd", operator: ">=", target: 100 }));
  assert.ok(check.ok);
  assert.equal(compare(sel.value, check.forecast), true);
});

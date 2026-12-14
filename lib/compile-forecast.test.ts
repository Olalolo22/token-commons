import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newDb } from "pg-mem";
import {
  compileForecast,
  consistency,
  maxHorizonDaysForMetric,
  resolveTakePredicateRead,
} from "./compile-forecast";
import { insertTakeTx } from "./repo";
import type { ForecastSpec } from "./types";

/**
 * Compile-on-write (#33) and stance-vs-predicate coherence (#35) tests.
 *
 * Covers every rejection case in #33 (unknown metric with closest valid ids,
 * unit mismatch, missing target, missing/inverted between bounds, horizon
 * outside metric availability), prose-only Takes with forecast: null, and all
 * stance × metric-direction × operator coherence combinations in #35.
 */

test("unknown metric like 'vibes' is refused and names valid metric ids (#33)", () => {
  const res = compileForecast(
    { metric: "vibes", operator: ">=", target: 100, quote_unit: "USD" },
    14,
  );
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "unknown_metric");
    assert.match(res.reason, /unknown metric "vibes"/i);
    assert.match(res.detail, /price_usd/);
    assert.match(res.detail, /market_cap_usd/);
  }
});

test("unit mismatch like market_cap_usd declared in SOL is refused (#33)", () => {
  const res = compileForecast(
    { metric: "market_cap_usd", operator: ">=", target: 1_000_000_000, quote_unit: "SOL" },
    30,
  );
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "unit_mismatch");
    assert.match(res.reason, /SOL/);
    assert.match(res.reason, /USD/);
  }
});

test("'>' / '>=' / '<' / '<=' without a finite target is refused (#33)", () => {
  for (const op of [">", ">=", "<", "<="] as const) {
    const res = compileForecast(
      { metric: "price_usd", operator: op, quote_unit: "USD" },
      14,
    );
    assert.equal(res.ok, false, `operator ${op} without target must fail`);
    if (!res.ok) assert.equal(res.code, "missing_target");
  }
});

test("'between' requires both bounds and rejects inverted target_low > target_high (#33)", () => {
  const missingHigh = compileForecast(
    { metric: "price_usd", operator: "between", target_low: 100, quote_unit: "USD" },
    14,
  );
  assert.equal(missingHigh.ok, false);
  if (!missingHigh.ok) assert.equal(missingHigh.code, "invalid_between_bounds");

  const inverted = compileForecast(
    {
      metric: "price_usd",
      operator: "between",
      target_low: 250,
      target_high: 200,
      quote_unit: "USD",
    },
    14,
  );
  assert.equal(inverted.ok, false);
  if (!inverted.ok) {
    assert.equal(inverted.code, "invalid_between_bounds");
    assert.match(inverted.reason, /inverted/i);
  }

  const valid = compileForecast(
    {
      metric: "price_usd",
      operator: "between",
      target_low: 180,
      target_high: 220,
      quote_unit: "USD",
    },
    14,
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.targetLow, 180);
    assert.equal(valid.targetHigh, 220);
    assert.equal(valid.target, null);
  }
});

test("horizon outside metric availability (e.g. 365d on 24h-only metric) is refused (#33)", () => {
  assert.equal(maxHorizonDaysForMetric("price_change_24h_pct"), 30);
  const res = compileForecast(
    { metric: "price_change_24h_pct", operator: ">=", target: 5, quote_unit: "PERCENT" },
    365,
  );
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "horizon_out_of_range");
    assert.match(res.reason, /365/);
  }

  // Within availability passes cleanly
  const ok = compileForecast(
    { metric: "price_change_24h_pct", operator: ">=", target: 5, quote_unit: "%" },
    14,
  );
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.metric.id, "price_change_24h_pct");
    assert.equal(ok.metric.unit, "PERCENT");
  }
});

test("valid aliases resolve to canonical metric ids and compile cleanly (#33)", () => {
  const res = compileForecast(
    { metric: "price", operator: ">=", target: 200, quote_unit: "USD" },
    30,
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.metric.id, "price_usd");
    assert.equal(res.predicate.metricId, "price_usd");
    assert.equal(res.predicate.field, "current_price");
    assert.equal(res.target, 200);
  }
});

test("prose-only Take (forecast: null) and compiled Take both persist cleanly in takes table (#33)", async () => {
  const mem = newDb();
  const schema = fs.readFileSync(path.join(process.cwd(), "lib", "schema.sql"), "utf8");
  mem.public.none(schema);
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();

  await pool.query("INSERT INTO accounts (id, display_name) VALUES ('acc_1', 'Ada')");
  await pool.query(
    `INSERT INTO tokens (id, network, address, symbol, name, metadata_source)
     VALUES ('tok_sol', 'solana-mainnet-beta', 'So11111111111111111111111111111111111111112', 'SOL', 'Solana', 'seed')`,
  );

  // 1. Prose-only Take (forecast: null) succeeds with null compiled column
  await insertTakeTx(
    pool,
    {
      tokenId: "tok_sol",
      authorType: "human",
      authorId: "acc_1",
      title: "Prose-only governance thesis",
      body: "Validator client diversity reduces single-client outage risk over the coming quarter.",
      stance: "bullish",
      horizonAt: "2027-01-15T00:00:00.000Z",
      invalidationConditions: ["Single client maintains >85% stake share"],
      forecast: null,
      forecastCompiled: null,
      baselineSnapshotId: null,
      evidence: [],
    },
    "take_prose",
  );

  // 2. Compiled Take stores forecast_compiled_json alongside forecast_spec_json
  const spec: ForecastSpec = {
    metric: "market_cap_usd",
    operator: ">=",
    target: 100_000_000_000,
    quote_unit: "USD",
  };
  const compiled = compileForecast(spec, 60);
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;

  await insertTakeTx(
    pool,
    {
      tokenId: "tok_sol",
      authorType: "human",
      authorId: "acc_1",
      title: "SOL market cap above $100B",
      body: "Sustained DEX share and fee burn lift SOL market cap past $100B within 60 days.",
      stance: "bullish",
      horizonAt: "2027-02-15T00:00:00.000Z",
      invalidationConditions: ["Daily DEX volume drops below $400M for 10 days"],
      forecast: spec,
      forecastCompiled: compiled.predicate,
      baselineSnapshotId: null,
      evidence: [],
    },
    "take_compiled",
  );

  const rows = (
    await pool.query(
      "SELECT id, forecast_spec_json, forecast_compiled_json FROM takes ORDER BY id ASC",
    )
  ).rows as Array<{ id: string; forecast_spec_json: unknown; forecast_compiled_json: unknown }>;

  const proseRow = rows.find((r) => r.id === "take_prose");
  const compiledRow = rows.find((r) => r.id === "take_compiled");
  assert.equal(proseRow?.forecast_spec_json, null);
  assert.equal(proseRow?.forecast_compiled_json, null);
  assert.ok(compiledRow?.forecast_compiled_json);

  await pool.end();
});

test("consistency() derives stance-vs-predicate coherence from metric direction and operator (#35)", () => {
  const priceUp = compileForecast(
    { metric: "price_usd", operator: ">=", target: 200, quote_unit: "USD" },
    14,
  );
  const priceDown = compileForecast(
    { metric: "price_usd", operator: "<=", target: 100, quote_unit: "USD" },
    14,
  );
  // market_cap_rank is lower_is_bullish (rank 3 is better than rank 10)
  const rankUp = compileForecast(
    { metric: "market_cap_rank", operator: ">=", target: 15, quote_unit: "COUNT" },
    30,
  );
  const rankDown = compileForecast(
    { metric: "market_cap_rank", operator: "<=", target: 3, quote_unit: "COUNT" },
    30,
  );
  const supplyUp = compileForecast(
    { metric: "circulating_supply", operator: ">=", target: 500_000_000, quote_unit: "COUNT" },
    30,
  );
  const betweenPrice = compileForecast(
    { metric: "price_usd", operator: "between", target_low: 120, target_high: 160, quote_unit: "USD" },
    14,
  );

  // higher_is_bullish
  assert.equal(consistency(priceUp, "bullish"), "consistent");
  assert.equal(consistency(priceUp, "bearish"), "inconsistent");
  assert.equal(consistency(priceDown, "bullish"), "inconsistent");
  assert.equal(consistency(priceDown, "bearish"), "consistent");

  // lower_is_bullish (rank >= 15 is bearish; rank <= 3 is bullish)
  assert.equal(consistency(rankUp, "bullish"), "inconsistent");
  assert.equal(consistency(rankUp, "bearish"), "consistent");
  assert.equal(consistency(rankDown, "bullish"), "consistent");
  assert.equal(consistency(rankDown, "bearish"), "inconsistent");

  // neutral stance, neutral metric, between operator, or null -> unknown
  assert.equal(consistency(priceUp, "neutral"), "unknown");
  assert.equal(consistency(supplyUp, "bullish"), "unknown");
  assert.equal(consistency(betweenPrice, "bullish"), "unknown");
  assert.equal(consistency(null, "bullish"), "unknown");
});

test("resolveTakePredicateRead flags stance/predicate mismatch as advisory warning on read (#35)", () => {
  const read = resolveTakePredicateRead({
    stance: "bullish",
    forecast_spec_json: JSON.stringify({
      metric: "price_usd",
      operator: "<=",
      target: 0.15,
      quote_unit: "USD",
    }),
    horizon_at: "2027-01-14T00:00:00.000Z",
    created_at: "2027-01-01T00:00:00.000Z",
  });
  assert.ok(read.compiledForecast);
  assert.equal(read.compiledForecast?.metricId, "price_usd");
  assert.equal(read.stanceConsistency, "inconsistent");
  assert.match(read.consistencyWarning ?? "", /disagrees/i);
});

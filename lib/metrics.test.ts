import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { MarketSnapshotPayload } from "./coingecko";
import {
  metricDefinitions,
  metricDefinition,
  metricIds,
  metricProvenance,
  readMetric,
  type MetricRead,
  type MetricUnavailableCode,
} from "./metrics";

/**
 * The metric registry (#34).
 *
 * The bug these guard: a Take declaring `market_cap_usd >= 100` on JUP was
 * evaluated against `current_price` and stored as `not_met` with
 * `observed_value=0.2022` while the row still said `metric=market_cap_usd`.
 * So a metric name must resolve to its own field, an unreadable metric must be
 * unavailable, and nothing may be coerced to 0.
 *
 * JUP's payload below is the shape `/coins/markets` returned, trimmed to the
 * fields `MarketSnapshotPayload` declares. Nothing here touches the network.
 */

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

function expectUnavailable(read: MetricRead): { unavailable: string; code: MetricUnavailableCode } {
  if (!("unavailable" in read)) assert.fail(`expected unavailable, got ${JSON.stringify(read)}`);
  return read;
}

function expectValue(read: MetricRead): number {
  if (!("value" in read)) assert.fail(`expected a value, got ${read.unavailable}`);
  return read.value;
}

/** The same payload with every registered field populated. */
const COMPLETE: MarketSnapshotPayload = { ...JUP, max_supply: 6_999_000_000 };

test("a declared market cap reads the market cap, not the price", () => {
  assert.equal(expectValue(readMetric(JUP, "market_cap_usd")), 671_849_135);
  assert.equal(expectValue(readMetric(JUP, "price_usd")), 0.2022178530239514);
});

test("volume, rank, FDV and 24h high/low each read their own field", () => {
  assert.equal(expectValue(readMetric(JUP, "volume_24h_usd")), 43_512_000);
  assert.equal(expectValue(readMetric(JUP, "market_cap_rank")), 71);
  assert.equal(expectValue(readMetric(JUP, "fdv_usd")), 1_011_000_000);
  assert.equal(expectValue(readMetric(JUP, "high_24h_usd")), 0.2091);
  assert.equal(expectValue(readMetric(JUP, "low_24h_usd")), 0.1982);
});

test("supplies read the supply fields", () => {
  assert.equal(expectValue(readMetric(JUP, "circulating_supply")), 3_322_000_000);
  assert.equal(expectValue(readMetric(JUP, "total_supply")), 6_999_000_000);
  assert.equal(expectValue(readMetric(COMPLETE, "max_supply")), 6_999_000_000);
});

test("every registered metric resolves from a payload that carries it", () => {
  for (const def of metricDefinitions()) {
    assert.equal(expectValue(readMetric(COMPLETE, def.id)), COMPLETE[def.field], def.id);
  }
});

test("the registry is keyed by distinct canonical ids with no alias collisions", () => {
  const ids = metricIds();
  assert.equal(new Set(ids).size, ids.length);
  const seen = new Map<string, string>();
  for (const def of metricDefinitions()) {
    for (const name of [def.id, ...def.aliases]) {
      const owner = seen.get(name);
      assert.equal(owner, undefined, `"${name}" is claimed by both ${owner} and ${def.id}`);
      seen.set(name, def.id);
      assert.equal(metricDefinition(name)?.id, def.id);
    }
  }
});

test("names already used by the composer, seed and agent resolve to canonical metrics", () => {
  // The composer defaults to "price"; the seed and the agent use "price_usd".
  assert.equal(metricDefinition("price")?.id, "price_usd");
  assert.equal(metricDefinition("price_usd")?.id, "price_usd");
  assert.equal(metricDefinition(" Price_USD ")?.id, "price_usd");
  assert.equal(metricDefinition("market_cap")?.id, "market_cap_usd");
  assert.equal(metricDefinition("total_volume")?.id, "volume_24h_usd");
});

test("an unknown metric is unavailable and never falls back to price", () => {
  const read = expectUnavailable(readMetric(JUP, "liquidity_usd"));
  assert.equal(read.code, "unknown_metric");
  assert.equal("value" in read, false);
});

test("a missing field is unavailable, not zero", () => {
  const { total_volume: _omitted, ...withoutVolume } = JUP;
  assert.equal(expectUnavailable(readMetric(withoutVolume, "volume_24h_usd")).code, "field_missing");

  // JUP reports max_supply: null, which is "not published", not 0.
  assert.equal(expectUnavailable(readMetric(JUP, "max_supply")).code, "field_missing");
});

test("no payload at all is unavailable, not zero", () => {
  for (const payload of [null, undefined, "{}", 42]) {
    assert.equal(expectUnavailable(readMetric(payload, "market_cap_usd")).code, "field_missing");
  }
});

test("zero is a real value and survives the read", () => {
  assert.equal(expectValue(readMetric({ ...JUP, market_cap: 0 }, "market_cap_usd")), 0);
  assert.equal(expectValue(readMetric({ ...JUP, total_volume: 0 }, "volume_24h_usd")), 0);
});

test("a non-numeric field is refused rather than coerced", () => {
  const stringy = readMetric({ ...JUP, market_cap: "671849135" }, "market_cap_usd");
  assert.equal(expectUnavailable(stringy).code, "value_not_numeric");
  const nan = readMetric({ ...JUP, market_cap: Number.NaN }, "market_cap_usd");
  assert.equal(expectUnavailable(nan).code, "value_not_numeric");
});

test("provenance names the registry id and the payload field", () => {
  const def = metricDefinition("market_cap_usd");
  assert.ok(def);
  assert.deepEqual(metricProvenance(def), {
    metric: "market_cap_usd",
    field_path: "market_snapshot.payload_json.market_cap",
    unit: "USD",
    direction: "higher_is_bullish",
  });
});

test("the evaluator reads no unqualified price on the baseline or observation path", () => {
  // Regression guard for #34: the defect was two unconditional `current_price`
  // reads in lib/evaluate.ts. Every metric now goes through readMetric.
  const source = readFileSync(fileURLToPath(new URL("./evaluate.ts", import.meta.url)), "utf8");
  assert.equal(source.includes("current_price"), false);
});

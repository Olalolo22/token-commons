import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newDb } from "pg-mem";
import {
  ONCHAIN_TOKEN_POOLS_ENDPOINT,
  parseOnchainPoolsResponse,
  type CoinGeckoOnchainPoolRaw,
} from "./coingecko";
import { POOL_CACHE_TTL_MS, POOL_PROVIDER, poolsForToken, type PoolQueryable } from "./pools";
import type { Token } from "./types";

/**
 * Onchain pool & liquidity context tests (PRODUCT §9 #3, §11; ARCH §6; #25).
 *
 * Verifies:
 *   - Raw CoinGecko `/onchain/networks/solana/tokens/{mint}/pools` payloads
 *     parse string USD values, keep missing values `null` (never `0`), and sort
 *     deepest-first.
 *   - Pool snapshots persist in `pool_snapshots` separately from `market_snapshots`.
 *   - Warm-cache reads (< 60s) return `freshness: "cached"` with ZERO outbound calls.
 *   - Unsupported / devnet / empty-pool tokens return explicit `unavailable` with
 *     a reason and never fabricate `$0`.
 *   - Provider errors fall back honestly to cached snapshots when available.
 */

const JUP_TOKEN: Token = {
  id: "tok_jup",
  network: "solana-mainnet-beta",
  address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  symbol: "JUP",
  name: "Jupiter",
  coingecko_id: "jupiter-exchange-solana",
  decimals: 6,
  metadata_source: "seed",
  is_demo: false,
};

const DEVNET_TOKEN: Token = {
  id: "tok_dev_test",
  network: "solana-devnet",
  address: "TestMint11111111111111111111111111111111111",
  symbol: "TEST",
  name: "Devnet Test",
  coingecko_id: null,
  decimals: 6,
  metadata_source: "devnet-cpmm-pool",
  is_demo: true,
};

const SAMPLE_RAW_POOLS: CoinGeckoOnchainPoolRaw[] = [
  {
    id: "solana_pool_orca",
    type: "pool",
    attributes: {
      address: "OrcaPool111111111111111111111111111111111111",
      name: "JUP / SOL",
      reserve_in_usd: "411230.10",
      volume_usd: { h24: "503396.30" },
      pool_created_at: "2024-02-01T00:00:00Z",
    },
    relationships: { dex: { data: { id: "orca" } } },
  },
  {
    id: "solana_pool_meteora",
    type: "pool",
    attributes: {
      address: "MeteoraPool111111111111111111111111111111111",
      name: "JUP / SOL",
      reserve_in_usd: "1370321.42",
      volume_usd: { h24: "1015166.40" },
      pool_created_at: "2024-01-31T00:00:00Z",
    },
    relationships: { dex: { data: { id: "meteora" } } },
  },
  {
    id: "solana_pool_null_reserve",
    type: "pool",
    attributes: {
      address: "ZeroFiPool1111111111111111111111111111111111",
      name: "JUP / USDC",
      reserve_in_usd: null,
      volume_usd: { h24: "454056.74" },
      pool_created_at: null,
    },
    relationships: { dex: { data: { id: "zerofi" } } },
  },
];

async function createPoolDb(): Promise<{ db: PoolQueryable; close: () => Promise<void> }> {
  const mem = newDb();
  const schema = fs.readFileSync(path.join(process.cwd(), "lib", "schema.sql"), "utf8");
  mem.public.none(schema);
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();

  const db: PoolQueryable = {
    query: async (sql, params = []) => (await pool.query(sql, params)).rows,
    execute: async (sql, params = []) => (await pool.query(sql, params)).rowCount ?? 0,
  };

  for (const t of [JUP_TOKEN, DEVNET_TOKEN]) {
    await db.execute(
      `INSERT INTO tokens (id, network, address, symbol, name, coingecko_id, decimals, metadata_source, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [t.id, t.network, t.address, t.symbol, t.name, t.coingecko_id, t.decimals, t.metadata_source, t.is_demo],
    );
  }

  return { db, close: () => pool.end() };
}

test("parseOnchainPoolsResponse sorts deepest-first and preserves null reserves rather than coercing to 0", () => {
  const parsed = parseOnchainPoolsResponse({ data: SAMPLE_RAW_POOLS });
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].dex, "meteora");
  assert.equal(parsed[0].reserveInUsd, 1370321.42);
  assert.equal(parsed[0].volume24hUsd, 1015166.4);
  assert.equal(parsed[1].dex, "orca");
  assert.equal(parsed[1].reserveInUsd, 411230.1);
  assert.equal(parsed[2].dex, "zerofi");
  assert.equal(parsed[2].reserveInUsd, null, "missing reserve must stay null, never 0");
  assert.equal(parsed[2].volume24hUsd, 454056.74);
});

test("supported token caches pools in pool_snapshots (separate from market_snapshots) and makes 0 outbound calls on warm cache", async () => {
  const { db, close } = await createPoolDb();
  let fetchCalls = 0;
  let nowMs = Date.parse("2026-12-14T12:00:00.000Z");

  const deps = {
    db,
    getTokenById: async (id: string) => (id === JUP_TOKEN.id ? JUP_TOKEN : undefined),
    fetchOnchainTokenPools: async (mint: string) => {
      fetchCalls += 1;
      return {
        pools: parseOnchainPoolsResponse({ data: SAMPLE_RAW_POOLS }),
        sourceEndpoint: ONCHAIN_TOKEN_POOLS_ENDPOINT(mint),
      };
    },
    now: () => nowMs,
  };

  // Cold read -> fetches once, writes pool_snapshots, leaves market_snapshots untouched
  const first = await poolsForToken(JUP_TOKEN.id, deps);
  assert.equal(fetchCalls, 1);
  assert.equal(first.freshness, "live");
  assert.equal(first.provider, POOL_PROVIDER);
  assert.equal(first.deepestPool?.dex, "meteora");
  assert.equal(first.deepestPool?.reserveInUsd, 1370321.42);
  assert.equal(first.pools.length, 3);
  assert.equal(first.retrievedAt, "2026-12-14T12:00:00.000Z");

  const marketRows = await db.query<{ c: string }>("SELECT COUNT(*)::text AS c FROM market_snapshots");
  assert.equal(Number(marketRows[0].c), 0, "pool snapshots must never be stored in market_snapshots");
  const poolRows = await db.query<{ c: string }>("SELECT COUNT(*)::text AS c FROM pool_snapshots");
  assert.equal(Number(poolRows[0].c), 3);

  // Warm read within TTL -> ZERO outbound calls
  nowMs += POOL_CACHE_TTL_MS - 5_000;
  const second = await poolsForToken(JUP_TOKEN.id, deps);
  assert.equal(fetchCalls, 1, "warm cache must not make an outbound onchain call");
  assert.equal(second.freshness, "cached");
  assert.equal(second.deepestPool?.dex, "meteora");
  assert.equal(second.pools.length, 3);
  assert.equal(second.error, null);

  await close();
});

test("unsupported devnet token or empty provider response returns unavailable with explicit reason, never 0", async () => {
  const { db, close } = await createPoolDb();
  let fetchCalls = 0;

  // Devnet token: no outbound call at all
  const devnetRes = await poolsForToken(DEVNET_TOKEN.id, {
    db,
    getTokenById: async () => DEVNET_TOKEN,
    fetchOnchainTokenPools: async () => {
      fetchCalls += 1;
      return { pools: [], sourceEndpoint: "" };
    },
    now: () => Date.parse("2026-12-14T12:00:00.000Z"),
  });
  assert.equal(fetchCalls, 0);
  assert.equal(devnetRes.freshness, "unavailable");
  assert.equal(devnetRes.deepestPool, null);
  assert.deepEqual(devnetRes.pools, []);
  assert.match(devnetRes.error ?? "", /mainnet/i);

  // Mainnet token with 0 pools reported by provider
  const emptyRes = await poolsForToken(JUP_TOKEN.id, {
    db,
    getTokenById: async () => JUP_TOKEN,
    fetchOnchainTokenPools: async (mint) => ({
      pools: [],
      sourceEndpoint: ONCHAIN_TOKEN_POOLS_ENDPOINT(mint),
    }),
    now: () => Date.parse("2026-12-14T12:00:00.000Z"),
  });
  assert.equal(emptyRes.freshness, "unavailable");
  assert.equal(emptyRes.deepestPool, null);
  assert.match(emptyRes.error ?? "", /no Solana onchain pools/i);

  await close();
});

test("provider failure after TTL expiry falls back honestly to cached pools with error message", async () => {
  const { db, close } = await createPoolDb();
  let nowMs = Date.parse("2026-12-14T12:00:00.000Z");

  await poolsForToken(JUP_TOKEN.id, {
    db,
    getTokenById: async () => JUP_TOKEN,
    fetchOnchainTokenPools: async (mint) => ({
      pools: parseOnchainPoolsResponse({ data: SAMPLE_RAW_POOLS }),
      sourceEndpoint: ONCHAIN_TOKEN_POOLS_ENDPOINT(mint),
    }),
    now: () => nowMs,
  });

  // Advance past TTL and simulate 429 rate-limit error
  nowMs += POOL_CACHE_TTL_MS + 10_000;
  const degraded = await poolsForToken(JUP_TOKEN.id, {
    db,
    getTokenById: async () => JUP_TOKEN,
    fetchOnchainTokenPools: async () => {
      throw new Error("CoinGecko 429: rate limited");
    },
    now: () => nowMs,
  });

  assert.equal(degraded.freshness, "cached");
  assert.equal(degraded.deepestPool?.dex, "meteora");
  assert.match(degraded.error ?? "", /429/);

  await close();
});

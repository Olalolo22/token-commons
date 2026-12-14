import type { QueryResultRow } from "pg";
import { fetchOnchainTokenPools, type CoinGeckoOnchainPool } from "./coingecko";
import { execute as dbExecute, newId, query as dbQuery } from "./db";
import { getTokenById } from "./repo";
import type { Freshness } from "./market";
import type { Token } from "./types";

/**
 * Cached Solana onchain pool & liquidity context (PRODUCT §9 #3, §11; ARCH §6; #25).
 *
 * Rules:
 *   - Stored in `pool_snapshots` separately from `market_snapshots` (/coins/markets)
 *     so liquidity and market-snapshot provenance are never merged.
 *   - Cached on the same 60s cadence as `marketForToken` (`CACHE_TTL_MS = 60_000`);
 *     warm page views make zero outbound CoinGecko Onchain calls.
 *   - When a token has no supported onchain pool data (e.g. devnet test mint or
 *     provider returns empty/error with no cache), returns `freshness: "unavailable"`
 *     with an explicit reason — never fabricates `$0` or `0`.
 */

export const POOL_PROVIDER = "CoinGecko Onchain";
export const POOL_CACHE_TTL_MS = 60_000;
const MAX_STORED_POOLS_PER_REFRESH = 10;

export interface PoolSummary {
  poolAddress: string;
  poolName: string;
  dex: string;
  reserveInUsd: number | null;
  volume24hUsd: number | null;
  observedAt: string | null;
}

export interface PoolContextView {
  provider: string;
  sourceEndpoint: string | null;
  freshness: Freshness;
  retrievedAt: string | null;
  deepestPool: PoolSummary | null;
  pools: PoolSummary[];
  error: string | null;
}

export interface StoredPoolSnapshot {
  id: string;
  token_id: string;
  provider: string;
  source_endpoint: string;
  pool_address: string;
  pool_name: string;
  dex: string;
  reserve_in_usd: number | null;
  volume_24h_usd: number | null;
  observed_at: string | null;
  retrieved_at: string;
}

export interface PoolQueryable {
  query: <T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ) => Promise<T[]>;
  execute: (sql: string, params?: unknown[]) => Promise<number>;
}

const defaultPoolDb: PoolQueryable = {
  query: dbQuery,
  execute: dbExecute,
};

export interface PoolDeps {
  db: PoolQueryable;
  getTokenById: (id: string) => Promise<Token | undefined>;
  fetchOnchainTokenPools: typeof fetchOnchainTokenPools;
  now: () => number;
}

export const defaultPoolDeps: PoolDeps = {
  db: defaultPoolDb,
  getTokenById,
  fetchOnchainTokenPools,
  now: () => Date.now(),
};

function toIsoOrNull(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function toNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Load the latest cached batch of pool snapshots for `tokenId` (all rows sharing
 * the most recent `retrieved_at`), ordered deepest-first by `reserve_in_usd`.
 */
export async function latestPoolBatchForToken(
  tokenId: string,
  db: PoolQueryable = defaultPoolDb,
): Promise<{
  provider: string;
  sourceEndpoint: string;
  retrievedAt: string;
  pools: PoolSummary[];
} | null> {
  const latest = await db.query<{
    retrieved_at: Date | string;
    provider: string;
    source_endpoint: string;
  }>(
    `SELECT retrieved_at, provider, source_endpoint
       FROM pool_snapshots
      WHERE token_id = $1
      ORDER BY retrieved_at DESC
      LIMIT 1`,
    [tokenId],
  );
  if (latest.length === 0) return null;

  const retrievedAt = toIsoOrNull(latest[0].retrieved_at);
  if (!retrievedAt) return null;

  const rows = await db.query<StoredPoolSnapshot>(
    `SELECT id, token_id, provider, source_endpoint, pool_address, pool_name,
            dex, reserve_in_usd, volume_24h_usd, observed_at, retrieved_at
       FROM pool_snapshots
      WHERE token_id = $1 AND retrieved_at = $2
      ORDER BY reserve_in_usd DESC NULLS LAST, volume_24h_usd DESC NULLS LAST, pool_address ASC`,
    [tokenId, retrievedAt],
  );

  const pools: PoolSummary[] = rows.map((r) => ({
    poolAddress: String(r.pool_address),
    poolName: String(r.pool_name),
    dex: String(r.dex),
    reserveInUsd: toNumberOrNull(r.reserve_in_usd),
    volume24hUsd: toNumberOrNull(r.volume_24h_usd),
    observedAt: toIsoOrNull(r.observed_at),
  }));

  return {
    provider: String(latest[0].provider),
    sourceEndpoint: String(latest[0].source_endpoint),
    retrievedAt,
    pools,
  };
}

/** Persist one refresh batch of pools with a single shared `retrievedAt` timestamp. */
export async function insertPoolSnapshots(
  input: {
    tokenId: string;
    provider: string;
    sourceEndpoint: string;
    retrievedAt: string;
    pools: CoinGeckoOnchainPool[];
  },
  db: PoolQueryable = defaultPoolDb,
): Promise<number> {
  const batch = input.pools.slice(0, MAX_STORED_POOLS_PER_REFRESH);
  for (const pool of batch) {
    await db.execute(
      `INSERT INTO pool_snapshots
         (id, token_id, provider, source_endpoint, pool_address, pool_name, dex,
          reserve_in_usd, volume_24h_usd, payload_json, observed_at, retrieved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)`,
      [
        newId("pool"),
        input.tokenId,
        input.provider,
        input.sourceEndpoint,
        pool.poolAddress,
        pool.poolName,
        pool.dex,
        pool.reserveInUsd,
        pool.volume24hUsd,
        JSON.stringify(pool.raw),
        pool.observedAt,
        input.retrievedAt,
      ],
    );
  }
  return batch.length;
}

/**
 * Read Solana onchain pool liquidity context for a token (#25).
 *
 * - Warm cache (< 60s old): returns `freshness: "cached"` with zero outbound calls.
 * - Cold cache on Solana mainnet: fetches from CoinGecko Onchain, stores in
 *   `pool_snapshots`, and returns `freshness: "live"`.
 * - Non-mainnet / unsupported tokens or empty results: returns `freshness: "unavailable"`
 *   with an explicit reason, never fabricating `$0`.
 */
export async function poolsForToken(
  tokenId: string,
  depsOverride: Partial<PoolDeps> = {},
): Promise<PoolContextView> {
  const deps: PoolDeps = { ...defaultPoolDeps, ...depsOverride };
  const token = await deps.getTokenById(tokenId);
  if (!token) {
    return {
      provider: POOL_PROVIDER,
      sourceEndpoint: null,
      freshness: "unavailable",
      retrievedAt: null,
      deepestPool: null,
      pools: [],
      error: "unknown token",
    };
  }

  if (token.network !== "solana-mainnet-beta") {
    return {
      provider: POOL_PROVIDER,
      sourceEndpoint: null,
      freshness: "unavailable",
      retrievedAt: null,
      deepestPool: null,
      pools: [],
      error: `onchain pool liquidity is only tracked for Solana mainnet tokens (not ${token.network})`,
    };
  }

  const cached = await latestPoolBatchForToken(token.id, deps.db);
  if (cached) {
    const age = deps.now() - Date.parse(cached.retrievedAt);
    if (Number.isFinite(age) && age < POOL_CACHE_TTL_MS) {
      return {
        provider: cached.provider,
        sourceEndpoint: cached.sourceEndpoint,
        freshness: "cached",
        retrievedAt: cached.retrievedAt,
        deepestPool: cached.pools[0] ?? null,
        pools: cached.pools,
        error: null,
      };
    }
  }

  try {
    const fetched = await deps.fetchOnchainTokenPools(token.address);
    if (fetched.pools.length === 0) {
      if (cached) {
        return {
          provider: cached.provider,
          sourceEndpoint: cached.sourceEndpoint,
          freshness: "cached",
          retrievedAt: cached.retrievedAt,
          deepestPool: cached.pools[0] ?? null,
          pools: cached.pools,
          error: "provider returned no pools on latest refresh",
        };
      }
      return {
        provider: POOL_PROVIDER,
        sourceEndpoint: fetched.sourceEndpoint,
        freshness: "unavailable",
        retrievedAt: null,
        deepestPool: null,
        pools: [],
        error: "no Solana onchain pools reported by CoinGecko for this mint",
      };
    }

    const retrievedAt = new Date(deps.now()).toISOString();
    await insertPoolSnapshots(
      {
        tokenId: token.id,
        provider: POOL_PROVIDER,
        sourceEndpoint: fetched.sourceEndpoint,
        retrievedAt,
        pools: fetched.pools,
      },
      deps.db,
    );

    const summaries: PoolSummary[] = fetched.pools
      .slice(0, MAX_STORED_POOLS_PER_REFRESH)
      .map((p) => ({
        poolAddress: p.poolAddress,
        poolName: p.poolName,
        dex: p.dex,
        reserveInUsd: p.reserveInUsd,
        volume24hUsd: p.volume24hUsd,
        observedAt: p.observedAt,
      }));

    return {
      provider: POOL_PROVIDER,
      sourceEndpoint: fetched.sourceEndpoint,
      freshness: "live",
      retrievedAt,
      deepestPool: summaries[0] ?? null,
      pools: summaries,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (cached) {
      return {
        provider: cached.provider,
        sourceEndpoint: cached.sourceEndpoint,
        freshness: "cached",
        retrievedAt: cached.retrievedAt,
        deepestPool: cached.pools[0] ?? null,
        pools: cached.pools,
        error: message,
      };
    }
    return {
      provider: POOL_PROVIDER,
      sourceEndpoint: null,
      freshness: "unavailable",
      retrievedAt: null,
      deepestPool: null,
      pools: [],
      error: message,
    };
  }
}

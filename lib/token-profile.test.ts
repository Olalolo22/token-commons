import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newDb } from "pg-mem";
import { TOKEN_PROFILE_ENDPOINT, type CoinGeckoProfilePayload } from "./coingecko";
import {
  DESCRIPTION_MAX_CHARS,
  formatGenesisDate,
  formatProfileDate,
  formatProfileRank,
  formatProfileSupply,
  formatProfileUsd,
  getCachedTokenProfile,
  NOT_PUBLISHED_LABEL,
  refreshAllTokenProfiles,
  refreshTokenProfile,
  sanitizePlainText,
  truncateDescription,
  type ProfileQueryable,
  type TokenProfileDeps,
} from "./token-profile";
import type { Token } from "./types";

/**
 * Token profile cache & null-handling tests (PRODUCT §8 layer 1, §11; #15).
 *
 * Uses the real `lib/schema.sql` in pg-mem to verify `token_profiles` storage,
 * warm-cache zero-outbound-call guarantees, plain-text/HTML safety, and explicit
 * null handling (e.g. JUP's null `genesis_date` reading as "not published by the
 * provider" rather than 0 or blank).
 */

const SCHEMA_SQL = fs.readFileSync(path.join(process.cwd(), "lib", "schema.sql"), "utf8");

const SEEDED_TOKENS: Token[] = [
  { id: "tok_sol", network: "solana-mainnet-beta", address: "So11111111111111111111111111111111111111112", symbol: "SOL", name: "Solana", coingecko_id: "solana", decimals: 9, metadata_source: "coingecko", is_demo: false },
  { id: "tok_jup", network: "solana-mainnet-beta", address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", symbol: "JUP", name: "Jupiter", coingecko_id: "jupiter-exchange-solana", decimals: 6, metadata_source: "coingecko", is_demo: false },
  { id: "tok_jto", network: "solana-mainnet-beta", address: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", symbol: "JTO", name: "Jito", coingecko_id: "jito-governance-token", decimals: 9, metadata_source: "coingecko", is_demo: false },
  { id: "tok_pyth", network: "solana-mainnet-beta", address: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", symbol: "PYTH", name: "Pyth Network", coingecko_id: "pyth-network", decimals: 6, metadata_source: "coingecko", is_demo: false },
  { id: "tok_hnt", network: "solana-mainnet-beta", address: "hntyVP6YFm1Hg25TN9WGLqM12b8TQmcknKrdu1oxWux", symbol: "HNT", name: "Helium", coingecko_id: "helium", decimals: 8, metadata_source: "coingecko", is_demo: false },
];

const FIXTURE_PAYLOADS: Record<string, CoinGeckoProfilePayload> = {
  solana: {
    id: "solana",
    symbol: "sol",
    name: "Solana",
    description: { en: "Solana is a layer-1 blockchain designed for high-throughput, low-fee execution." },
    categories: ["Smart Contract Platform", "Layer 1 (L1)", "Solana Ecosystem"],
    links: {
      homepage: ["https://solana.com", ""],
      twitter_screen_name: "solana",
      blockchain_site: ["https://explorer.solana.com/", "javascript:alert(1)"],
      chat_url: ["https://discord.gg/solana"],
    },
    genesis_date: "2020-03-16",
    market_cap_rank: 5,
    sentiment_votes_up_percentage: 74.2,
    watchlist_portfolio_users: 1_200_000,
    last_updated: "2026-12-12T15:00:00.000Z",
    market_data: {
      ath: { usd: 293.31 },
      atl: { usd: 0.500801 },
      ath_date: { usd: "2025-01-19T11:15:27.957Z" },
      atl_date: { usd: "2020-05-11T19:35:23.449Z" },
      circulating_supply: 490_000_000,
      total_supply: 580_000_000,
      max_supply: null,
    },
  },
  "jupiter-exchange-solana": {
    id: "jupiter-exchange-solana",
    symbol: "jup",
    name: "Jupiter",
    description: {
      en: "Jupiter is the primary swap aggregation engine on Solana. ".repeat(12),
    },
    categories: ["Decentralized Exchange (DEX)", "Solana Ecosystem", "Aggregator"],
    links: {
      homepage: ["https://jup.ag"],
      twitter_screen_name: "JupiterExchange",
      blockchain_site: ["https://solscan.io/token/JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"],
      chat_url: [],
    },
    genesis_date: null,
    market_cap_rank: 83,
    sentiment_votes_up_percentage: 66.67,
    watchlist_portfolio_users: 139_039,
    last_updated: "2026-12-12T15:05:00.000Z",
    market_data: {
      ath: { usd: 2.0 },
      atl: { usd: 0.45 },
      ath_date: { usd: "2024-01-31T15:02:47.304Z" },
      atl_date: { usd: "2024-02-21T00:00:00.000Z" },
      circulating_supply: 1_350_000_000,
      total_supply: 10_000_000_000,
      max_supply: 10_000_000_000,
    },
  },
  "jito-governance-token": {
    id: "jito-governance-token",
    symbol: "jto",
    name: "Jito",
    description: { en: "<p>Jito builds MEV-aware liquid staking infrastructure on <b>Solana</b>.</p>" },
    categories: ["Liquid Staking", "Solana Ecosystem"],
    links: { homepage: ["https://www.jito.network"] },
    genesis_date: "2023-12-07",
    market_cap_rank: 140,
    last_updated: "2026-12-12T15:06:00.000Z",
    market_data: {
      ath: { usd: 6.01 },
      atl: { usd: null },
      ath_date: { usd: "2023-12-07T16:00:00.000Z" },
      atl_date: { usd: null },
      circulating_supply: 300_000_000,
      total_supply: 1_000_000_000,
      max_supply: 1_000_000_000,
    },
  },
  "pyth-network": {
    id: "pyth-network",
    symbol: "pyth",
    name: "Pyth Network",
    description: { en: "Pyth delivers first-party financial market data on-chain." },
    categories: ["Oracle", "Solana Ecosystem"],
    links: { homepage: ["https://pyth.network"] },
    genesis_date: "2023-11-20",
    market_cap_rank: 95,
    last_updated: "2026-12-12T15:07:00.000Z",
    market_data: {
      ath: { usd: 1.15 },
      atl: { usd: 0.22 },
      ath_date: { usd: "2024-03-16T00:00:00.000Z" },
      atl_date: { usd: "2024-08-05T00:00:00.000Z" },
      circulating_supply: 3_600_000_000,
      total_supply: 10_000_000_000,
      max_supply: 10_000_000_000,
    },
  },
  helium: {
    id: "helium",
    symbol: "hnt",
    name: "Helium",
    description: { en: "Helium is a decentralized wireless network settled on Solana." },
    categories: ["DePIN", "Solana Ecosystem"],
    links: { homepage: ["https://www.helium.com"] },
    genesis_date: "2019-07-29",
    market_cap_rank: 110,
    last_updated: "2026-12-12T15:08:00.000Z",
    market_data: {
      ath: { usd: 54.88 },
      atl: { usd: 0.11 },
      ath_date: { usd: "2021-11-12T00:00:00.000Z" },
      atl_date: { usd: "2020-04-18T00:00:00.000Z" },
      circulating_supply: 170_000_000,
      total_supply: 223_000_000,
      max_supply: 223_000_000,
    },
  },
};

async function createProfileDb(): Promise<{
  db: ProfileQueryable;
  deps: TokenProfileDeps;
  fetches: string[];
}> {
  const mem = newDb();
  mem.public.none(SCHEMA_SQL);
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  const client = (await pool.connect()) as unknown as ProfileQueryable;

  for (const t of SEEDED_TOKENS) {
    await client.query(
      `INSERT INTO tokens (id, network, address, symbol, name, coingecko_id, decimals, metadata_source, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [t.id, t.network, t.address, t.symbol, t.name, t.coingecko_id, t.decimals, t.metadata_source, t.is_demo],
    );
  }

  const fetches: string[] = [];
  const deps: TokenProfileDeps = {
    db: client,
    listTokens: async () => SEEDED_TOKENS,
    fetchTokenProfile: async (coingeckoId) => {
      fetches.push(coingeckoId);
      const payload = FIXTURE_PAYLOADS[coingeckoId];
      if (!payload) throw new Error(`missing fixture for ${coingeckoId}`);
      return {
        payload,
        sourceEndpoint: TOKEN_PROFILE_ENDPOINT(coingeckoId),
        observedAt: payload.last_updated ?? null,
      };
    },
    now: () => Date.parse("2026-12-12T15:30:00.000Z"),
  };

  return { db: client, deps, fetches };
}

test("all five seeded tokens refresh with provider, endpoint, observedAt, and retrievedAt intact", async () => {
  const { db, deps, fetches } = await createProfileDb();
  const results = await refreshAllTokenProfiles({}, deps);

  assert.equal(results.length, 5);
  assert.ok(results.every((r) => r.status === "refreshed"));
  assert.equal(fetches.length, 5);

  // Warm-cache page reads make zero outbound CoinGecko calls.
  for (const token of SEEDED_TOKENS) {
    const cached = await getCachedTokenProfile(token, { db });
    assert.ok(cached, `expected cached profile for ${token.symbol}`);
    assert.equal(cached.provider, "CoinGecko");
    assert.equal(cached.sourceEndpoint, TOKEN_PROFILE_ENDPOINT(token.coingecko_id!));
    assert.equal(cached.retrievedAt, "2026-12-12T15:30:00.000Z");
    assert.ok(cached.description && cached.description.length > 0);
  }
  assert.equal(fetches.length, 5, "cached reads must make zero outbound CoinGecko calls");

  // Running refresh again inside the warm window also makes zero outbound calls.
  const secondPass = await refreshAllTokenProfiles({}, deps);
  assert.ok(secondPass.every((r) => r.status === "cached"));
  assert.equal(fetches.length, 5, "warm refresh must make zero outbound CoinGecko calls");
});

test("JUP's null genesis_date and missing ATH/ATL render as not published, never blank or zero", async () => {
  const { db, deps } = await createProfileDb();
  const jup = SEEDED_TOKENS.find((t) => t.symbol === "JUP")!;
  const jto = SEEDED_TOKENS.find((t) => t.symbol === "JTO")!;

  await refreshTokenProfile(jup, {}, deps);
  await refreshTokenProfile(jto, {}, deps);

  const jupProfile = await getCachedTokenProfile(jup, { db });
  assert.ok(jupProfile);
  assert.equal(jupProfile.genesisDate, null);
  assert.equal(formatGenesisDate(jupProfile.genesisDate), NOT_PUBLISHED_LABEL);
  assert.notEqual(formatGenesisDate(jupProfile.genesisDate), "");
  assert.notEqual(formatGenesisDate(jupProfile.genesisDate), "0");
  assert.equal(jupProfile.marketCapRank, 83);
  assert.equal(jupProfile.watchlistUsers, 139_039);

  // JUP's long description is truncated with an explicit CoinGecko read-more link.
  assert.equal(jupProfile.descriptionTruncated, true);
  assert.ok((jupProfile.descriptionPreview?.length ?? 0) <= DESCRIPTION_MAX_CHARS + 1);
  assert.equal(
    jupProfile.links.coingeckoUrl,
    "https://www.coingecko.com/en/coins/jupiter-exchange-solana",
  );

  // JTO's null ATL renders as not published by the provider, and HTML tags are stripped.
  const jtoProfile = await getCachedTokenProfile(jto, { db });
  assert.ok(jtoProfile);
  assert.equal(jtoProfile.atlUsd, null);
  assert.equal(formatProfileUsd(jtoProfile.atlUsd), NOT_PUBLISHED_LABEL);
  assert.equal(formatProfileDate(jtoProfile.atlDate), NOT_PUBLISHED_LABEL);
  assert.doesNotMatch(jtoProfile.description ?? "", /<[^>]+>/);
  assert.equal(
    jtoProfile.description,
    "Jito builds MEV-aware liquid staking infrastructure on Solana.",
  );
});

test("null formatters never return zero or empty string, and unsafe URLs are dropped", async () => {
  assert.equal(formatGenesisDate(null), NOT_PUBLISHED_LABEL);
  assert.equal(formatGenesisDate("   "), NOT_PUBLISHED_LABEL);
  assert.equal(formatProfileUsd(null), NOT_PUBLISHED_LABEL);
  assert.equal(formatProfileUsd(Number.NaN), NOT_PUBLISHED_LABEL);
  assert.equal(formatProfileSupply(null), NOT_PUBLISHED_LABEL);
  assert.equal(formatProfileRank(null), NOT_PUBLISHED_LABEL);
  assert.equal(formatProfileRank(0), NOT_PUBLISHED_LABEL);
  assert.equal(formatProfileRank(83), "#83");
  assert.equal(sanitizePlainText("<p>First</p><p>Plain <b>text</b>.</p>"), "First Plain text.");
  assert.deepEqual(truncateDescription("Short text", 50), { preview: "Short text", truncated: false });

  const { db, deps } = await createProfileDb();
  const sol = SEEDED_TOKENS[0];
  await refreshTokenProfile(sol, {}, deps);
  const solProfile = await getCachedTokenProfile(sol, { db });
  assert.ok(solProfile);
  assert.deepEqual(solProfile.links.explorers, ["https://explorer.solana.com/"]);
  assert.equal(solProfile.links.twitterUrl, "https://x.com/solana");
  assert.equal(solProfile.maxSupply, null);
  assert.equal(formatProfileSupply(solProfile.maxSupply), NOT_PUBLISHED_LABEL);
});

test("force refresh updates the cached row in place without duplicating", async () => {
  const { db, deps, fetches } = await createProfileDb();
  const sol = SEEDED_TOKENS[0];

  await refreshTokenProfile(sol, {}, deps);
  assert.equal(fetches.length, 1);

  const laterDeps: TokenProfileDeps = {
    ...deps,
    now: () => Date.parse("2026-12-12T16:00:00.000Z"),
  };
  const updated = await refreshTokenProfile(sol, { force: true }, laterDeps);
  assert.equal(updated.status, "refreshed");
  assert.equal(fetches.length, 2);
  assert.equal(updated.profile?.retrievedAt, "2026-12-12T16:00:00.000Z");

  const countRes = await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM token_profiles WHERE token_id = $1", [
    sol.id,
  ]);
  assert.equal(countRes.rows[0]?.n, 1);
});

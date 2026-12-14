/**
 * CoinGecko API client.
 *
 * Server-side only. The API key never reaches the browser: every call
 * happens inside a route handler or server component.
 *
 * CoinGecko runs two independent tier systems with different hosts *and*
 * different auth headers. A Pro/Analyst key sent to the demo host (or a demo key
 * sent to the Pro host) is rejected with a 401 that looks exactly like a bad key,
 * which is expensive to diagnose later. So host and header are decided together,
 * in one place, from `resolveCoinGeckoConfig()` — never independently.
 *
 *   plan=demo (default) -> https://api.coingecko.com/api/v3       x-cg-demo-api-key
 *   plan=pro|analyst|paid -> https://pro-api.coingecko.com/api/v3  x-cg-pro-api-key
 *
 * `COINGECKO_BASE_URL`, when set, overrides the host for either plan; the header
 * pairing still follows the plan.
 */

export type CoinGeckoPlan = "demo" | "pro";

export type CoinGeckoAuthHeader = "x-cg-demo-api-key" | "x-cg-pro-api-key";

const DEMO_BASE = "https://api.coingecko.com/api/v3";
const PRO_BASE = "https://pro-api.coingecko.com/api/v3";

/** Plans that mean "a paid tier key", whatever the provider calls it. */
const PRO_PLAN_ALIASES = new Set(["pro", "analyst", "paid"]);

export interface CoinGeckoConfig {
  plan: CoinGeckoPlan;
  baseUrl: string;
  /** The header this plan expects. Derived from the plan, never from the key. */
  authHeaderName: CoinGeckoAuthHeader;
}

/** Normalise a raw `COINGECKO_PLAN` value to a known plan. Unknown -> demo. */
function normalizePlan(raw: string | undefined): CoinGeckoPlan {
  const value = (raw ?? "").trim().toLowerCase();
  return PRO_PLAN_ALIASES.has(value) ? "pro" : "demo";
}

/**
 * Single source of truth for host and auth-header pairing.
 *
 * Pure with respect to its `env` argument so it can be unit-tested without
 * mutating `process.env`.
 */
export function resolveCoinGeckoConfig(
  env: Record<string, string | undefined> = process.env,
): CoinGeckoConfig {
  const plan = normalizePlan(env.COINGECKO_PLAN);
  const override = env.COINGECKO_BASE_URL?.trim();
  const baseUrl = override && override.length > 0
    ? override
    : plan === "pro"
      ? PRO_BASE
      : DEMO_BASE;
  return {
    plan,
    baseUrl,
    authHeaderName: plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key",
  };
}

/**
 * Headers for a resolved config.
 *
 * At most one auth header is ever set, and only when a key is actually present.
 * The key length floor is the original client's: a placeholder shorter than 11
 * characters is not a key and is dropped rather than sent to be rejected.
 */
export function buildCoinGeckoHeaders(
  config: CoinGeckoConfig,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const h: Record<string, string> = { accept: "application/json" };
  const key = env.COINGECKO_API_KEY?.trim();
  if (key && key.length > 10) h[config.authHeaderName] = key;
  return h;
}

export class MarketDataError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "MarketDataError";
  }
}

export interface MarketSnapshotPayload {
  id: string;
  symbol: string;
  name: string;
  image?: { thumb?: string; large?: string } | string | null;
  current_price: number | null;
  market_cap: number | null;
  market_cap_rank: number | null;
  fully_diluted_valuation: number | null;
  total_volume: number | null;
  high_24h: number | null;
  low_24h: number | null;
  price_change_percentage_24h: number | null;
  price_change_percentage_7d_in_currency?: number | null;
  circulating_supply: number | null;
  total_supply: number | null;
  max_supply: number | null;
  ath: number | null;
  ath_change_percentage: number | null;
  last_updated: string | null;
}

export interface PricePoint {
  t: number;
  p: number;
}

export async function getJson<T>(path: string, revalidate = 60): Promise<T> {
  // Resolve per call so the plan/host/header pairing is one decision, and so a
  // runtime env change is picked up without a module reload.
  const config = resolveCoinGeckoConfig();
  const res = await fetch(`${config.baseUrl}${path}`, {
    headers: buildCoinGeckoHeaders(config),
    next: { revalidate },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new MarketDataError(
      `CoinGecko ${path} -> ${res.status}${body ? `: ${body.slice(0, 160)}` : ""}`,
      res.status,
    );
  }
  return (await res.json()) as T;
}

/** Search for a coin by name or symbol. */
export async function searchCoins(q: string) {
  const json = await getJson<{ coins: any[] }>(
    `/search?query=${encodeURIComponent(q)}`,
    120,
  );
  return (json.coins ?? []).slice(0, 12).map((c) => ({
    id: c.id as string,
    name: c.name as string,
    symbol: c.symbol as string,
    thumb: c.thumb as string,
    market_cap_rank: (c.market_cap_rank as number | null) ?? null,
  }));
}

export interface SolanaCoinIdentity {
  coingecko_id: string;
  name: string;
  symbol: string;
  /** The Solana mint address. A ticker is never an identifier on its own. */
  address: string;
  thumb: string | null;
  market_cap_rank: number | null;
}

/**
 * Resolve a CoinGecko coin id to its Solana mint.
 *
 * The search endpoint returns ids and tickers but never a contract address, so
 * every candidate has to be resolved before it can be shown: a result without
 * a mint is not a token we can open a feed for. Coins that exist only on
 * another chain are dropped rather than displayed as unresolvable.
 */
export async function solanaIdentityForCoin(coingeckoId: string): Promise<SolanaCoinIdentity | null> {
  const coin = await getJson<{
    id: string;
    name: string;
    symbol: string;
    image?: { thumb?: string } | null;
    market_cap_rank?: number | null;
    platforms?: Record<string, string>;
  }>(`/coins/${encodeURIComponent(coingeckoId)}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`, 300);

  const address = coin.platforms?.solana;
  if (!address) return null;

  return {
    coingecko_id: coin.id,
    name: coin.name,
    symbol: coin.symbol.toUpperCase(),
    address,
    thumb: (typeof coin.image === "object" ? coin.image?.thumb : null) ?? null,
    market_cap_rank: coin.market_cap_rank ?? null,
  };
}

export interface CoinStatusUpdate {
  created_at: string | null;
  title: string;
  description: string;
  user: string | null;
  user_title: string | null;
}

/**
 * Status updates published on the CoinGecko coin page.
 *
 * These are the provider's own editorial records, so they are usable as sourced
 * token events with an attributable publication time. Most coins have none —
 * an empty array means "no source record", not "nothing happened".
 */
export async function fetchStatusUpdates(coingeckoId: string): Promise<CoinStatusUpdate[]> {
  const coin = await getJson<{ status_updates?: CoinStatusUpdate[] }>(
    `/coins/${encodeURIComponent(coingeckoId)}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`,
    300,
  );
  return (coin.status_updates ?? []).filter((u) => (u.title || "").trim().length > 0);
}

export interface PlatformIndexEntry {
  id: string;
  symbol: string;
  name: string;
  address: string;
}

/**
 * CoinGecko's full coin list with contract addresses, restricted to Solana.
 *
 * Resolving a search hit by calling `/coins/{id}` for each candidate costs one
 * request per result and collapses under the demo tier's rate limit. One list
 * fetch answers every candidate for an hour instead.
 */
export async function fetchSolanaPlatformIndex(): Promise<PlatformIndexEntry[]> {
  const list = await getJson<Array<{ id: string; symbol: string; name: string; platforms?: Record<string, string> }>>(
    `/coins/list?include_platform=true`,
    3600,
  );
  const out: PlatformIndexEntry[] = [];
  for (const c of list) {
    const address = c.platforms?.solana;
    if (!address) continue;
    out.push({ id: c.id, symbol: c.symbol.toUpperCase(), name: c.name, address });
  }
  return out;
}

/** Full market snapshot for one coin, including 7d change. */
export async function fetchSnapshot(coingeckoId: string): Promise<MarketSnapshotPayload> {
  const json = await getJson<MarketSnapshotPayload[]>(
    `/coins/markets?vs_currency=usd&ids=${encodeURIComponent(
      coingeckoId,
    )}&price_change_percentage=7d&sparkline=false&precision=full`,
    30,
  );
  const row = json?.[0];
  if (!row) throw new MarketDataError(`No market row for coin id "${coingeckoId}"`, 404);
  return row;
}

/** Hourly price series, used for token charts and Take performance charts. */
export async function fetchPriceSeries(
  coingeckoId: string,
  days: number,
): Promise<PricePoint[]> {
  const json = await getJson<{ prices: [number, number][] }>(
    `/coins/${encodeURIComponent(coingeckoId)}/market_chart?vs_currency=usd&days=${days}`,
    120,
  );
  return (json.prices ?? []).map(([t, p]) => ({ t, p }));
}

/**
 * Historical series over an explicit time range (#24).
 *
 * Unlike `fetchPriceSeries` (which asks for "the last N days as of now"), this
 * takes the window itself, so a Take can be scored against the data at its
 * declared horizon rather than against whatever is spot at evaluation time.
 *
 * Granularity is the provider's choice: 5-minutely inside the last 24h, hourly
 * from 1 to 90 days, daily beyond that.
 */
export interface MarketChartRange {
  prices: [number, number][];
  market_caps: [number, number][];
  total_volumes: [number, number][];
}

export async function fetchMarketChartRange(
  coingeckoId: string,
  fromMs: number,
  toMs: number,
): Promise<MarketChartRange> {
  const from = Math.floor(fromMs / 1000);
  const to = Math.floor(toMs / 1000);
  const json = await getJson<Partial<MarketChartRange>>(
    `/coins/${encodeURIComponent(coingeckoId)}/market_chart/range?vs_currency=usd&from=${from}&to=${to}`,
    300,
  );
  return {
    prices: json.prices ?? [],
    market_caps: json.market_caps ?? [],
    total_volumes: json.total_volumes ?? [],
  };
}

export interface CoinGeckoProfilePayload {
  id?: string;
  symbol?: string;
  name?: string;
  description?: { en?: string | null } | null;
  categories?: Array<string | null> | null;
  links?: {
    homepage?: Array<string | null> | null;
    twitter_screen_name?: string | null;
    blockchain_site?: Array<string | null> | null;
    chat_url?: Array<string | null> | null;
  } | null;
  genesis_date?: string | null;
  market_cap_rank?: number | null;
  sentiment_votes_up_percentage?: number | null;
  watchlist_portfolio_users?: number | null;
  last_updated?: string | null;
  market_data?: {
    ath?: { usd?: number | null } | null;
    atl?: { usd?: number | null } | null;
    ath_date?: { usd?: string | null } | null;
    atl_date?: { usd?: string | null } | null;
    circulating_supply?: number | null;
    total_supply?: number | null;
    max_supply?: number | null;
  } | null;
}

export const TOKEN_PROFILE_ENDPOINT = (coingeckoId: string) =>
  `/coins/${encodeURIComponent(coingeckoId)}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false`;

/**
 * Fetch a token's profile record from CoinGecko.
 *
 * Called only by the refresh script / background job — never per page view (#15).
 */
export async function fetchTokenProfile(coingeckoId: string): Promise<{
  payload: CoinGeckoProfilePayload;
  sourceEndpoint: string;
  observedAt: string | null;
}> {
  const sourceEndpoint = TOKEN_PROFILE_ENDPOINT(coingeckoId);
  const payload = await getJson<CoinGeckoProfilePayload>(sourceEndpoint, 0);
  return {
    payload,
    sourceEndpoint,
    observedAt: payload.last_updated ?? null,
  };
}

export interface CoinGeckoOnchainPoolRaw {
  id?: string;
  type?: string;
  attributes?: {
    address?: string | null;
    name?: string | null;
    reserve_in_usd?: string | number | null;
    volume_usd?: {
      h24?: string | number | null;
      h6?: string | number | null;
      h1?: string | number | null;
    } | null;
    pool_created_at?: string | null;
  } | null;
  relationships?: {
    dex?: {
      data?: { id?: string | null } | null;
    } | null;
  } | null;
}

export interface CoinGeckoOnchainPool {
  poolAddress: string;
  poolName: string;
  dex: string;
  reserveInUsd: number | null;
  volume24hUsd: number | null;
  observedAt: string | null;
  raw: CoinGeckoOnchainPoolRaw;
}

export const ONCHAIN_TOKEN_POOLS_ENDPOINT = (mint: string) =>
  `/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/pools`;

function parseOptionalUsd(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Normalise raw CoinGecko `/onchain/networks/solana/tokens/{mint}/pools` items.
 *
 * Unknown or missing reserves stay `null` — never coerced to `0` (§11).
 * Results are ordered deepest-first by `reserveInUsd` (nulls last).
 */
export function parseOnchainPoolsResponse(
  json: { data?: CoinGeckoOnchainPoolRaw[] | null } | null | undefined,
): CoinGeckoOnchainPool[] {
  const rows = Array.isArray(json?.data) ? json.data : [];
  const out: CoinGeckoOnchainPool[] = [];

  for (const row of rows) {
    const attrs = row?.attributes;
    const address = typeof attrs?.address === "string" ? attrs.address.trim() : "";
    if (!address) continue;
    const rawName = typeof attrs?.name === "string" ? attrs.name.trim() : "";
    const rawDex =
      typeof row?.relationships?.dex?.data?.id === "string"
        ? row.relationships.dex.data.id.trim()
        : "";
    const observedAt =
      typeof attrs?.pool_created_at === "string" && attrs.pool_created_at.trim()
        ? attrs.pool_created_at.trim()
        : null;

    out.push({
      poolAddress: address,
      poolName: rawName || address.slice(0, 8),
      dex: rawDex || "unknown",
      reserveInUsd: parseOptionalUsd(attrs?.reserve_in_usd),
      volume24hUsd: parseOptionalUsd(attrs?.volume_usd?.h24),
      observedAt,
      raw: row,
    });
  }

  out.sort((a, b) => {
    const ra = a.reserveInUsd ?? -1;
    const rb = b.reserveInUsd ?? -1;
    if (rb !== ra) return rb - ra;
    const va = a.volume24hUsd ?? -1;
    const vb = b.volume24hUsd ?? -1;
    return vb - va;
  });

  return out;
}

/**
 * Fetch Solana onchain pools for a mint from CoinGecko Onchain (#25).
 *
 * Cached by `lib/pools.ts` on the same cadence as market snapshots; never called
 * uncached per page view when a warm `pool_snapshots` batch exists.
 */
export async function fetchOnchainTokenPools(mint: string): Promise<{
  pools: CoinGeckoOnchainPool[];
  sourceEndpoint: string;
}> {
  const sourceEndpoint = ONCHAIN_TOKEN_POOLS_ENDPOINT(mint);
  const json = await getJson<{ data?: CoinGeckoOnchainPoolRaw[] }>(sourceEndpoint, 60);
  return {
    pools: parseOnchainPoolsResponse(json),
    sourceEndpoint,
  };
}


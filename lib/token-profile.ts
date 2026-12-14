import type { QueryResultRow } from "pg";
import { fetchTokenProfile, type CoinGeckoProfilePayload } from "./coingecko";
import { newId, query as dbQuery } from "./db";
import { compact, isoDate, usd } from "./format";
import { listTokens, parseJsonColumn } from "./repo";
import type { Token } from "./types";

/**
 * Cached token profile metadata (PRODUCT §8 layer 1, §9 #3, §10 #2, §11; #15).
 *
 * Rules:
 *   - Profiles are cached in `token_profiles` with provider, source_endpoint,
 *     observed_at, and retrieved_at — the same discipline as `market_snapshots`.
 *   - Page reads (`getCachedTokenProfile`) NEVER make outbound CoinGecko calls.
 *     Population happens only through `refreshTokenProfile` / `npm run refresh:token-profiles`
 *     (and best-effort at seed time).
 *   - Provider text is plain text only (never rendered as HTML) and truncated
 *     with an explicit "read more at CoinGecko" link when long.
 *   - Missing provider fields (`null` genesis_date, ATH/ATL, supplies, rank)
 *     render as "not published by the provider" — never as 0 or empty string.
 */

export const PROFILE_PROVIDER = "CoinGecko";
export const NOT_PUBLISHED_LABEL = "not published by the provider";
export const DEFAULT_PROFILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DESCRIPTION_MAX_CHARS = 360;

export interface StoredTokenProfile {
  id: string;
  token_id: string;
  provider: string;
  source_endpoint: string;
  payload_json: CoinGeckoProfilePayload | string;
  observed_at: string | null;
  retrieved_at: string;
}

export interface TokenProfileLinks {
  homepage: string[];
  twitterHandle: string | null;
  twitterUrl: string | null;
  explorers: string[];
  chat: string[];
  coingeckoUrl: string | null;
}

export interface TokenProfileView {
  tokenId: string;
  provider: string;
  sourceEndpoint: string;
  observedAt: string | null;
  retrievedAt: string;
  description: string | null;
  descriptionPreview: string | null;
  descriptionTruncated: boolean;
  categories: string[];
  links: TokenProfileLinks;
  genesisDate: string | null;
  athUsd: number | null;
  athDate: string | null;
  atlUsd: number | null;
  atlDate: string | null;
  circulatingSupply: number | null;
  totalSupply: number | null;
  maxSupply: number | null;
  marketCapRank: number | null;
  sentimentVotesUpPct: number | null;
  watchlistUsers: number | null;
}

export interface ProfileQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}

const defaultQueryable: ProfileQueryable = {
  async query<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) {
    return { rows: await dbQuery<T>(sql, params) };
  },
};

export interface TokenProfileDeps {
  db: ProfileQueryable;
  fetchTokenProfile: typeof fetchTokenProfile;
  listTokens: typeof listTokens;
  now: () => number;
}

export const defaultTokenProfileDeps: TokenProfileDeps = {
  db: defaultQueryable,
  fetchTokenProfile,
  listTokens,
  now: () => Date.now(),
};

/* ----------------------------------------------------- sanitisation & nulls */

function toIsoOrNull(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toIsoRequired(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : v;
}

function finiteNumberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Strip any HTML tags and collapse whitespace so provider descriptions are
 * strictly plain text even if an upstream coin includes markup.
 */
export function sanitizePlainText(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/<\/?(p|div|br|li|h[1-6]|tr)\b[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function truncateDescription(
  text: string | null,
  maxChars: number = DESCRIPTION_MAX_CHARS,
): { preview: string | null; truncated: boolean } {
  if (!text) return { preview: null, truncated: false };
  if (text.length <= maxChars) return { preview: text, truncated: false };
  const slice = text.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return { preview: `${cut.replace(/[.,;:\s]+$/, "")}…`, truncated: true };
}

function sanitizeHttpUrls(raw: Array<string | null> | null | undefined, cap = 4): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      const normalized = u.toString();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= cap) break;
    } catch {
      continue;
    }
  }
  return out;
}

function sanitizeTwitterHandle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const handle = raw.trim().replace(/^@+/, "");
  return /^[A-Za-z0-9_]{1,30}$/.test(handle) ? handle : null;
}

function sanitizeCategories(raw: Array<string | null> | null | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of raw) {
    const clean = sanitizePlainText(c);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** Explicit null formatters — missing provider fields NEVER render as 0 or "". */

export function formatGenesisDate(genesisDate: string | null | undefined): string {
  const trimmed = typeof genesisDate === "string" ? genesisDate.trim() : "";
  if (!trimmed) return NOT_PUBLISHED_LABEL;
  return trimmed;
}

export function formatProfileUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return NOT_PUBLISHED_LABEL;
  return usd(v);
}

export function formatProfileDate(iso: string | null | undefined): string {
  if (!iso || !iso.trim()) return NOT_PUBLISHED_LABEL;
  const formatted = isoDate(iso);
  return formatted === "—" ? NOT_PUBLISHED_LABEL : formatted;
}

export function formatProfileSupply(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return NOT_PUBLISHED_LABEL;
  return compact(v);
}

export function formatProfileRank(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return NOT_PUBLISHED_LABEL;
  return `#${Math.round(v)}`;
}

/* ---------------------------------------------------------- projection/map */

export function toTokenProfileView(
  row: StoredTokenProfile,
  coingeckoId: string | null,
): TokenProfileView {
  const payload = parseJsonColumn<CoinGeckoProfilePayload>(row.payload_json) ?? {};
  const description = sanitizePlainText(payload.description?.en);
  const { preview, truncated } = truncateDescription(description);
  const twitterHandle = sanitizeTwitterHandle(payload.links?.twitter_screen_name);
  const effectiveCgId = coingeckoId ?? (typeof payload.id === "string" && payload.id ? payload.id : null);

  return {
    tokenId: row.token_id,
    provider: row.provider,
    sourceEndpoint: row.source_endpoint,
    observedAt: toIsoOrNull(row.observed_at as unknown as Date | string | null),
    retrievedAt: toIsoRequired(row.retrieved_at as unknown as Date | string),
    description,
    descriptionPreview: preview,
    descriptionTruncated: truncated,
    categories: sanitizeCategories(payload.categories),
    links: {
      homepage: sanitizeHttpUrls(payload.links?.homepage, 2),
      twitterHandle,
      twitterUrl: twitterHandle ? `https://x.com/${twitterHandle}` : null,
      explorers: sanitizeHttpUrls(payload.links?.blockchain_site, 3),
      chat: sanitizeHttpUrls(payload.links?.chat_url, 2),
      coingeckoUrl: effectiveCgId
        ? `https://www.coingecko.com/en/coins/${encodeURIComponent(effectiveCgId)}`
        : null,
    },
    genesisDate: toIsoOrNull(payload.genesis_date),
    athUsd: finiteNumberOrNull(payload.market_data?.ath?.usd),
    athDate: toIsoOrNull(payload.market_data?.ath_date?.usd),
    atlUsd: finiteNumberOrNull(payload.market_data?.atl?.usd),
    atlDate: toIsoOrNull(payload.market_data?.atl_date?.usd),
    circulatingSupply: finiteNumberOrNull(payload.market_data?.circulating_supply),
    totalSupply: finiteNumberOrNull(payload.market_data?.total_supply),
    maxSupply: finiteNumberOrNull(payload.market_data?.max_supply),
    marketCapRank: finiteNumberOrNull(payload.market_cap_rank),
    sentimentVotesUpPct: finiteNumberOrNull(payload.sentiment_votes_up_percentage),
    watchlistUsers: finiteNumberOrNull(payload.watchlist_portfolio_users),
  };
}

/* -------------------------------------------------------- storage & caching */

export async function getStoredTokenProfile(
  db: ProfileQueryable,
  tokenId: string,
): Promise<StoredTokenProfile | undefined> {
  const res = await db.query<StoredTokenProfile>(
    "SELECT * FROM token_profiles WHERE token_id = $1 LIMIT 1",
    [tokenId],
  );
  return res.rows[0];
}

export async function upsertTokenProfile(
  db: ProfileQueryable,
  args: {
    tokenId: string;
    provider: string;
    sourceEndpoint: string;
    payload: CoinGeckoProfilePayload;
    observedAt: string | null;
    retrievedAt: string;
  },
): Promise<StoredTokenProfile> {
  const id = newId("prof");
  await db.query(
    `INSERT INTO token_profiles
       (id, token_id, provider, source_endpoint, payload_json, observed_at, retrieved_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)
     ON CONFLICT (token_id) DO UPDATE SET
       provider = EXCLUDED.provider,
       source_endpoint = EXCLUDED.source_endpoint,
       payload_json = EXCLUDED.payload_json,
       observed_at = EXCLUDED.observed_at,
       retrieved_at = EXCLUDED.retrieved_at`,
    [
      id,
      args.tokenId,
      args.provider,
      args.sourceEndpoint,
      JSON.stringify(args.payload),
      args.observedAt,
      args.retrievedAt,
    ],
  );
  const stored = await getStoredTokenProfile(db, args.tokenId);
  return stored!;
}

/**
 * Read a token's cached profile for a page or API request.
 *
 * Strictly cache-only: never makes an outbound CoinGecko call per page view (#15).
 */
export async function getCachedTokenProfile(
  token: Pick<Token, "id" | "coingecko_id">,
  depsOverride: Partial<Pick<TokenProfileDeps, "db">> = {},
): Promise<TokenProfileView | null> {
  const db = depsOverride.db ?? defaultTokenProfileDeps.db;
  const stored = await getStoredTokenProfile(db, token.id);
  if (!stored) return null;
  return toTokenProfileView(stored, token.coingecko_id);
}

export interface ProfileRefreshResult {
  tokenId: string;
  symbol: string;
  status: "refreshed" | "cached" | "skipped_no_coingecko_id" | "error";
  error: string | null;
  profile: TokenProfileView | null;
}

/**
 * Refresh one token's profile from CoinGecko into `token_profiles`.
 *
 * When a cached profile is younger than `maxAgeMs` and `force` is false, this
 * returns the cached row and makes zero outbound CoinGecko calls.
 */
export async function refreshTokenProfile(
  token: Pick<Token, "id" | "symbol" | "coingecko_id">,
  options: { force?: boolean; maxAgeMs?: number } = {},
  depsOverride: Partial<TokenProfileDeps> = {},
): Promise<ProfileRefreshResult> {
  const deps: TokenProfileDeps = { ...defaultTokenProfileDeps, ...depsOverride };

  if (!token.coingecko_id) {
    return {
      tokenId: token.id,
      symbol: token.symbol,
      status: "skipped_no_coingecko_id",
      error: null,
      profile: null,
    };
  }

  const maxAgeMs = options.maxAgeMs ?? DEFAULT_PROFILE_MAX_AGE_MS;
  const existing = await getStoredTokenProfile(deps.db, token.id);
  if (existing && !options.force) {
    const retrievedMs = new Date(
      toIsoRequired(existing.retrieved_at as unknown as Date | string),
    ).getTime();
    if (!Number.isNaN(retrievedMs) && deps.now() - retrievedMs < maxAgeMs) {
      return {
        tokenId: token.id,
        symbol: token.symbol,
        status: "cached",
        error: null,
        profile: toTokenProfileView(existing, token.coingecko_id),
      };
    }
  }

  try {
    const fetched = await deps.fetchTokenProfile(token.coingecko_id);
    const stored = await upsertTokenProfile(deps.db, {
      tokenId: token.id,
      provider: PROFILE_PROVIDER,
      sourceEndpoint: fetched.sourceEndpoint,
      payload: fetched.payload,
      observedAt: fetched.observedAt,
      retrievedAt: new Date(deps.now()).toISOString(),
    });
    return {
      tokenId: token.id,
      symbol: token.symbol,
      status: "refreshed",
      error: null,
      profile: toTokenProfileView(stored, token.coingecko_id),
    };
  } catch (err) {
    return {
      tokenId: token.id,
      symbol: token.symbol,
      status: "error",
      error: err instanceof Error ? err.message : String(err),
      profile: existing ? toTokenProfileView(existing, token.coingecko_id) : null,
    };
  }
}

export async function refreshAllTokenProfiles(
  options: { force?: boolean; maxAgeMs?: number } = {},
  depsOverride: Partial<TokenProfileDeps> = {},
): Promise<ProfileRefreshResult[]> {
  const deps: TokenProfileDeps = { ...defaultTokenProfileDeps, ...depsOverride };
  const tokens = await deps.listTokens();
  const results: ProfileRefreshResult[] = [];
  for (const token of tokens) {
    results.push(await refreshTokenProfile(token, options, deps));
  }
  return results;
}

import type { QueryResultRow } from "pg";
import { resolveTakePredicateRead } from "./compile-forecast";
import { query as dbQuery } from "./db";
import { listLinkedEventsForTakes } from "./event-links";
import { formatNewsSourceHealthNotes, type NewsSourceHealthRow } from "./news";
import { getToken, parseJsonColumn, type StoredSnapshot } from "./repo";
import { marketForToken, type Freshness, type MarketView } from "./market";
import type { MarketSnapshotPayload } from "./coingecko";
import {
  buildChallengeResponse,
  parseChallengeEvidenceRefs,
  type AuthorType,
  type Challenge,
  type ChallengeEvidenceRef,
  type ChallengeResponse,
  type Stance,
  type TakeWithMeta,
  type Token,
  type TokenEvent,
} from "./types";

/**
 * The token feed: market context, sourced events, root Takes, forks, and
 * challenges in one ordered, cursor-paginated stream (PRODUCT §8 layer 2, §10 #1;
 * ARCHITECTURE §4 `/feed`, §5).
 *
 * Four rules shape this payload:
 *   - A snapshot is an observation at a retrieval time, never "now". Each one
 *     carries its provider, endpoint, observation time, retrieval time, and age
 *     so the UI can refuse to present an old number as current.
 *   - Events are only what an integrated source actually reported. There is no
 *     generated commentary here.
 *   - Takes, forks, and challenges are attributed claims by a human or agent —
 *     never "verified" facts. Forks carry `parent_take_id` and challenges carry
 *     `take_id` + author so lineage and objections are followable from the stream.
 *   - Ordering never reads endorsements or support amounts (D-017). `latest` is
 *     strictly chronological; `active` orders by recency of real activity (new
 *     Take, new challenge, new fork, new event, or market snapshot).
 */

export type FeedSort = "latest" | "active";

export type FeedItemKind =
  | "token_event"
  | "market_update"
  | "take"
  | "fork"
  | "challenge";

export const DEFAULT_FEED_LIMIT = 25;
export const MAX_FEED_LIMIT = 100;

/** A snapshot older than this is reported as stale rather than current. */
export const STALE_AFTER_SECONDS = 15 * 60;

export interface MarketUpdate {
  snapshotId: string;
  provider: string;
  sourceEndpoint: string;
  retrievedAt: string;
  observedAt: string | null;
  ageSeconds: number;
  stale: boolean;
  priceUsd: number | null;
  change24hPct: number | null;
  volume24hUsd: number | null;
  marketCapUsd: number | null;
}

export interface SourcedProvenance {
  kind: "sourced";
  provider: string;
  sourceEndpoint: string | null;
  sourceRef: string | null;
  sourceUrl: string | null;
  observedAt: string | null;
  retrievedAt: string;
  isDemo: boolean;
}

export interface AttributedProvenance {
  kind: "attributed";
  authorType: AuthorType;
  authorId: string;
  authorName: string | null;
  authorWallet: string | null;
  agentName: string | null;
  agentOperatorName: string | null;
  publishedAt: string;
  isDemo: boolean;
}

export type FeedProvenance = SourcedProvenance | AttributedProvenance;

export interface FeedFork extends TakeWithMeta {
  /** Non-null parent Take id so lineage is followable directly from the stream. */
  parent_take_id: string;
  parent_take_title: string | null;
  parent_take_author_name: string | null;
}

export interface FeedChallenge extends Challenge {
  is_demo: boolean;
  take_title: string;
  take_stance: Stance;
  author_name: string | null;
  author_wallet: string | null;
  agent_name: string | null;
  agent_operator_name: string | null;
  evidenceRefs: ChallengeEvidenceRef[];
  response: ChallengeResponse | null;
  /** Epistemic status: a challenge is always attributed, never verified. */
  attribution: "attributed";
}

export type FeedItem =
  | {
      kind: "token_event";
      id: string;
      at: string;
      provenance: SourcedProvenance;
      event: TokenEvent;
    }
  | {
      kind: "market_update";
      id: string;
      at: string;
      provenance: SourcedProvenance;
      update: MarketUpdate;
    }
  | {
      kind: "take";
      id: string;
      at: string;
      provenance: AttributedProvenance;
      linkedEventIds: string[];
      take: TakeWithMeta;
    }
  | {
      kind: "fork";
      id: string;
      at: string;
      provenance: AttributedProvenance;
      parent_take_id: string;
      linkedEventIds: string[];
      fork: FeedFork;
    }
  | {
      kind: "challenge";
      id: string;
      at: string;
      provenance: AttributedProvenance;
      take_id: string;
      challenge: FeedChallenge;
    };

export interface FeedCursor {
  v: 1;
  sort: FeedSort;
  at: string;
  id: string;
}

export interface FeedPageMeta {
  limit: number;
  cursor: string | null;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface TokenFeedCounts {
  rootTakes: number;
  events: number;
  marketUpdates: number;
  /** Display metadata, explicitly not a truth score. */
  challenges: number;
  forks: number;
  endorsements: number;
}

export interface TokenFeedPayload {
  token: Token;
  sort: FeedSort;
  generatedAt: string;
  market: {
    provider: string;
    retrievedAt: string | null;
    freshness: Freshness;
    error: string | null;
    priceUsd: number | null;
    change24hPct: number | null;
    change7dPct: number | null;
    volume24hUsd: number | null;
    marketCapUsd: number | null;
    observedAt: string | null;
  };
  marketUpdates: MarketUpdate[];
  events: TokenEvent[];
  takes: TakeWithMeta[];
  forks: FeedFork[];
  challenges: FeedChallenge[];
  timeline: FeedItem[];
  page: FeedPageMeta;
  counts: TokenFeedCounts;
  /** How provisional data is labelled in this payload. */
  dataNotes: string[];
}

/* ----------------------------------------------------------- cursor & query */

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const POSITIVE_INT_RE = /^\d+$/;

export function encodeFeedCursor(input: { sort: FeedSort; at: string; id: string }): string {
  const payload: FeedCursor = {
    v: 1,
    sort: input.sort,
    at: input.at,
    id: input.id,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export type DecodeCursorResult =
  | { ok: true; cursor: FeedCursor }
  | { ok: false; error: string };

export function decodeFeedCursor(raw: string, expectedSort?: FeedSort): DecodeCursorResult {
  const trimmed = raw.trim();
  if (!trimmed || !BASE64URL_RE.test(trimmed)) {
    return { ok: false, error: "invalid cursor" };
  }

  let parsed: unknown;
  try {
    const json = Buffer.from(trimmed, "base64url").toString("utf8");
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, error: "invalid cursor" };
  }

  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "invalid cursor" };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1) return { ok: false, error: "unsupported cursor version" };
  if (obj.sort !== "latest" && obj.sort !== "active") {
    return { ok: false, error: "invalid cursor sort" };
  }
  if (typeof obj.at !== "string" || !obj.at || Number.isNaN(Date.parse(obj.at))) {
    return { ok: false, error: "invalid cursor timestamp" };
  }
  if (typeof obj.id !== "string" || !obj.id) {
    return { ok: false, error: "invalid cursor id" };
  }
  if (expectedSort && obj.sort !== expectedSort) {
    return { ok: false, error: "cursor does not match requested sort" };
  }

  return {
    ok: true,
    cursor: { v: 1, sort: obj.sort, at: obj.at, id: obj.id },
  };
}

export type ParseFeedQueryResult =
  | {
      ok: true;
      sort: FeedSort;
      limit: number;
      cursor: FeedCursor | null;
      rawCursor: string | null;
    }
  | { ok: false; error: string };

export function parseFeedQueryParams(searchParams: URLSearchParams): ParseFeedQueryResult {
  const rawSort = searchParams.get("sort") ?? "latest";
  if (rawSort !== "latest" && rawSort !== "active") {
    return { ok: false, error: "sort must be 'latest' or 'active'" };
  }

  const rawLimit = searchParams.get("limit");
  let limit = DEFAULT_FEED_LIMIT;
  if (rawLimit !== null && rawLimit !== "") {
    if (!POSITIVE_INT_RE.test(rawLimit)) {
      return {
        ok: false,
        error: `limit must be an integer between 1 and ${MAX_FEED_LIMIT}`,
      };
    }
    const parsedLimit = Number(rawLimit);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_FEED_LIMIT) {
      return {
        ok: false,
        error: `limit must be an integer between 1 and ${MAX_FEED_LIMIT}`,
      };
    }
    limit = parsedLimit;
  }

  const rawCursorParam = searchParams.get("cursor");
  if (rawCursorParam === null || rawCursorParam === "") {
    return { ok: true, sort: rawSort, limit, cursor: null, rawCursor: null };
  }

  const decoded = decodeFeedCursor(rawCursorParam, rawSort);
  if (!decoded.ok) return { ok: false, error: decoded.error };

  return {
    ok: true,
    sort: rawSort,
    limit,
    cursor: decoded.cursor,
    rawCursor: rawCursorParam.trim(),
  };
}

/* ------------------------------------------------------ SQL stream queries */

/**
 * Chronological stream (`sort=latest`) over all five feed kinds.
 *
 * Notice that neither `take_endorsements` nor `support_intents` appears
 * anywhere in this query (D-017).
 */
export const FEED_STREAM_LATEST_SQL = `
  SELECT 'token_event'::text AS kind,
         e.id AS id,
         COALESCE(e.occurred_at, e.published_at, e.retrieved_at) AS at
    FROM token_events e
   WHERE e.token_id = $1

  UNION ALL

  SELECT 'market_update'::text AS kind,
         s.id AS id,
         s.retrieved_at AS at
    FROM market_snapshots s
   WHERE s.token_id = $1

  UNION ALL

  SELECT 'take'::text AS kind,
         t.id AS id,
         t.created_at AS at
    FROM takes t
   WHERE t.token_id = $1 AND t.parent_take_id IS NULL

  UNION ALL

  SELECT 'fork'::text AS kind,
         f.id AS id,
         f.created_at AS at
    FROM takes f
   WHERE f.token_id = $1 AND f.parent_take_id IS NOT NULL

  UNION ALL

  SELECT 'challenge'::text AS kind,
         c.id AS id,
         c.created_at AS at
    FROM take_challenges c
    JOIN takes t ON t.id = c.take_id
   WHERE t.token_id = $1
`;

/**
 * Activity-recency stream (`sort=active`) over all five feed kinds.
 *
 * Takes and forks are ordered by the latest of their own publication, their
 * latest challenge, or their latest fork. Neither `take_endorsements` nor
 * `support_intents` is read (D-017).
 */
export const FEED_STREAM_ACTIVE_SQL = `
  SELECT 'token_event'::text AS kind,
         e.id AS id,
         COALESCE(e.occurred_at, e.published_at, e.retrieved_at) AS at
    FROM token_events e
   WHERE e.token_id = $1

  UNION ALL

  SELECT 'market_update'::text AS kind,
         s.id AS id,
         s.retrieved_at AS at
    FROM market_snapshots s
   WHERE s.token_id = $1

  UNION ALL

  SELECT 'take'::text AS kind,
         t.id AS id,
         CASE
           WHEN ch.max_at IS NOT NULL AND ch.max_at >= t.created_at AND (fk.max_at IS NULL OR ch.max_at >= fk.max_at) THEN ch.max_at
           WHEN fk.max_at IS NOT NULL AND fk.max_at >= t.created_at THEN fk.max_at
           ELSE t.created_at
         END AS at
    FROM takes t
    LEFT JOIN (
      SELECT c.take_id, MAX(c.created_at) AS max_at
        FROM take_challenges c
        JOIN takes ct ON ct.id = c.take_id
       WHERE ct.token_id = $1
       GROUP BY c.take_id
    ) ch ON ch.take_id = t.id
    LEFT JOIN (
      SELECT child.parent_take_id, MAX(child.created_at) AS max_at
        FROM takes child
       WHERE child.token_id = $1 AND child.parent_take_id IS NOT NULL
       GROUP BY child.parent_take_id
    ) fk ON fk.parent_take_id = t.id
   WHERE t.token_id = $1 AND t.parent_take_id IS NULL

  UNION ALL

  SELECT 'fork'::text AS kind,
         f.id AS id,
         CASE
           WHEN ch.max_at IS NOT NULL AND ch.max_at >= f.created_at AND (fk.max_at IS NULL OR ch.max_at >= fk.max_at) THEN ch.max_at
           WHEN fk.max_at IS NOT NULL AND fk.max_at >= f.created_at THEN fk.max_at
           ELSE f.created_at
         END AS at
    FROM takes f
    LEFT JOIN (
      SELECT c.take_id, MAX(c.created_at) AS max_at
        FROM take_challenges c
        JOIN takes ct ON ct.id = c.take_id
       WHERE ct.token_id = $1
       GROUP BY c.take_id
    ) ch ON ch.take_id = f.id
    LEFT JOIN (
      SELECT child.parent_take_id, MAX(child.created_at) AS max_at
        FROM takes child
       WHERE child.token_id = $1 AND child.parent_take_id IS NOT NULL
       GROUP BY child.parent_take_id
    ) fk ON fk.parent_take_id = f.id
   WHERE f.token_id = $1 AND f.parent_take_id IS NOT NULL

  UNION ALL

  SELECT 'challenge'::text AS kind,
         c.id AS id,
         c.created_at AS at
    FROM take_challenges c
    JOIN takes t ON t.id = c.take_id
   WHERE t.token_id = $1
`;

/* -------------------------------------------------------- queryable helpers */

export interface FeedQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}

const defaultQueryable: FeedQueryable = {
  async query<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) {
    return { rows: await dbQuery<T>(sql, params) };
  },
};

export interface FeedStreamEntry {
  kind: FeedItemKind;
  id: string;
  at: string;
}

function toIsoOrNull(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  return v;
}

function toIsoRequired(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : v;
}

function formatAuthorName(displayName: string | null, wallet: string | null): string | null {
  if (displayName) return displayName;
  if (!wallet) return null;
  return `${wallet.slice(0, 4)}…${wallet.slice(-4)}`;
}

function toMarketUpdate(snapshot: StoredSnapshot, now: number): MarketUpdate {
  const payload = parseJsonColumn<MarketSnapshotPayload>(snapshot.payload_json);
  const retrievedAt = toIsoRequired(snapshot.retrieved_at as unknown as Date | string);
  const observedAt = toIsoOrNull(snapshot.observed_at as unknown as Date | string | null);
  const ageSeconds = Math.max(0, Math.round((now - new Date(retrievedAt).getTime()) / 1000));
  return {
    snapshotId: snapshot.id,
    provider: snapshot.provider,
    sourceEndpoint: snapshot.source_endpoint,
    retrievedAt,
    observedAt,
    ageSeconds,
    stale: ageSeconds > STALE_AFTER_SECONDS,
    priceUsd: payload?.current_price ?? null,
    change24hPct: payload?.price_change_percentage_24h ?? null,
    volume24hUsd: payload?.total_volume ?? null,
    marketCapUsd: payload?.market_cap ?? null,
  };
}

/**
 * Fetch one keyset-paginated slice of `(kind, id, at)` entries from the unified
 * token stream. Fetches `limit + 1` rows so `hasMore` is exact without a
 * second count query.
 */
export async function queryFeedStreamPage(
  db: FeedQueryable,
  args: {
    tokenId: string;
    sort: FeedSort;
    cursor: FeedCursor | null;
    limit: number;
  },
): Promise<{ entries: FeedStreamEntry[]; hasMore: boolean }> {
  const inner = args.sort === "active" ? FEED_STREAM_ACTIVE_SQL : FEED_STREAM_LATEST_SQL;
  const fetchLimit = args.limit + 1;

  const sql = args.cursor
    ? `SELECT kind, id, to_char(timezone('UTC', at), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
         FROM (${inner}) AS stream
        WHERE (at < $2::timestamptz OR (at = $2::timestamptz AND id < $3::text))
        ORDER BY at DESC, id DESC
        LIMIT $4`
    : `SELECT kind, id, to_char(timezone('UTC', at), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
         FROM (${inner}) AS stream
        ORDER BY at DESC, id DESC
        LIMIT $2`;

  const params = args.cursor
    ? [args.tokenId, args.cursor.at, args.cursor.id, fetchLimit]
    : [args.tokenId, fetchLimit];

  const res = await db.query<FeedStreamEntry>(sql, params);
  const hasMore = res.rows.length > args.limit;
  const entries = hasMore ? res.rows.slice(0, args.limit) : res.rows;
  return { entries, hasMore };
}

export async function queryFeedCounts(
  db: FeedQueryable,
  tokenId: string,
): Promise<TokenFeedCounts> {
  const res = await db.query<{ k: string; n: number }>(
    `SELECT 'root_takes'::text AS k, COUNT(*)::int AS n
       FROM takes WHERE token_id = $1 AND parent_take_id IS NULL
     UNION ALL
     SELECT 'forks'::text AS k, COUNT(*)::int AS n
       FROM takes WHERE token_id = $1 AND parent_take_id IS NOT NULL
     UNION ALL
     SELECT 'challenges'::text AS k, COUNT(*)::int AS n
       FROM take_challenges c JOIN takes t ON t.id = c.take_id WHERE t.token_id = $1
     UNION ALL
     SELECT 'events'::text AS k, COUNT(*)::int AS n
       FROM token_events WHERE token_id = $1
     UNION ALL
     SELECT 'market_updates'::text AS k, COUNT(*)::int AS n
       FROM market_snapshots WHERE token_id = $1
     UNION ALL
     SELECT 'endorsements'::text AS k, COUNT(*)::int AS n
       FROM take_endorsements e JOIN takes t ON t.id = e.take_id WHERE t.token_id = $1`,
    [tokenId],
  );

  const byKey = new Map(res.rows.map((r) => [r.k, Number(r.n)]));
  return {
    rootTakes: byKey.get("root_takes") ?? 0,
    forks: byKey.get("forks") ?? 0,
    challenges: byKey.get("challenges") ?? 0,
    events: byKey.get("events") ?? 0,
    marketUpdates: byKey.get("market_updates") ?? 0,
    endorsements: byKey.get("endorsements") ?? 0,
  };
}

interface HydratedTakeRow extends Omit<TakeWithMeta, "author_name" | "baseline_price" | "agent_operator_name"> {
  author_display_name: string | null;
  agent_operator_display_name: string | null;
  agent_operator_wallet: string | null;
  baseline_payload_json: unknown;
  parent_take_title: string | null;
  parent_author_type: AuthorType | null;
  parent_author_display_name: string | null;
  parent_author_wallet: string | null;
  parent_agent_name: string | null;
}

interface HydratedChallengeRow extends Omit<Challenge, "is_demo"> {
  is_demo: boolean;
  take_title: string;
  take_stance: Stance;
  author_display_name: string | null;
  author_wallet: string | null;
  agent_name: string | null;
  agent_operator_display_name: string | null;
  agent_operator_wallet: string | null;
}

function inPlaceholders(count: number, start = 1): string {
  return Array.from({ length: count }, (_, i) => `$${start + i}`).join(", ");
}

async function hydrateEvents(db: FeedQueryable, ids: string[]): Promise<Map<string, TokenEvent>> {
  if (ids.length === 0) return new Map();
  const ph = inPlaceholders(ids.length);
  const res = await db.query<TokenEvent>(
    `SELECT * FROM token_events WHERE id IN (${ph})`,
    ids,
  );
  return new Map(
    res.rows.map((e) => [
      e.id,
      {
        ...e,
        occurred_at: toIsoOrNull(e.occurred_at as unknown as Date | string | null),
        published_at: toIsoOrNull(e.published_at as unknown as Date | string | null),
        retrieved_at: toIsoRequired(e.retrieved_at as unknown as Date | string),
        is_demo: Boolean(e.is_demo),
      },
    ]),
  );
}

async function hydrateSnapshots(
  db: FeedQueryable,
  ids: string[],
  now: number,
): Promise<Map<string, MarketUpdate>> {
  if (ids.length === 0) return new Map();
  const ph = inPlaceholders(ids.length);
  const res = await db.query<StoredSnapshot>(
    `SELECT * FROM market_snapshots WHERE id IN (${ph})`,
    ids,
  );
  return new Map(res.rows.map((s) => [s.id, toMarketUpdate(s, now)]));
}

async function hydrateTakes(
  db: FeedQueryable,
  ids: string[],
): Promise<Map<string, { take: TakeWithMeta; parentTitle: string | null; parentAuthorName: string | null }>> {
  if (ids.length === 0) return new Map();
  const ph = inPlaceholders(ids.length);
  const res = await db.query<HydratedTakeRow>(
    `SELECT t.*,
            acc.display_name AS author_display_name,
            wi.wallet_address AS author_wallet,
            tok.symbol AS token_symbol,
            tok.name AS token_name,
            tok.address AS token_address,
            tok.network AS token_network,
            tok.coingecko_id AS coingecko_id,
            agt.name AS agent_name,
            opacc.display_name AS agent_operator_display_name,
            opwi.wallet_address AS agent_operator_wallet,
            COALESCE(ec.cnt, 0)::int AS endorsement_count,
            COALESCE(cc.cnt, 0)::int AS challenge_count,
            COALESCE(fc.cnt, 0)::int AS fork_count,
            snap.payload_json AS baseline_payload_json,
            snap.retrieved_at AS baseline_retrieved_at,
            CASE
              WHEN cc.max_at IS NOT NULL AND cc.max_at >= t.created_at AND (fc.max_at IS NULL OR cc.max_at >= fc.max_at) THEN cc.max_at
              WHEN fc.max_at IS NOT NULL AND fc.max_at >= t.created_at THEN fc.max_at
              ELSE t.created_at
            END AS last_activity_at,
            pt.title AS parent_take_title,
            pt.author_type AS parent_author_type,
            pacc.display_name AS parent_author_display_name,
            pwi.wallet_address AS parent_author_wallet,
            pagt.name AS parent_agent_name
       FROM takes t
       JOIN tokens tok ON tok.id = t.token_id
       LEFT JOIN accounts acc ON acc.id = t.author_id AND t.author_type = 'human'
       LEFT JOIN (
         SELECT account_id, MIN(wallet_address) AS wallet_address
           FROM wallet_identities
          GROUP BY account_id
       ) wi ON wi.account_id = t.author_id AND t.author_type = 'human'
       LEFT JOIN agents agt ON agt.id = t.author_id AND t.author_type = 'agent'
       LEFT JOIN accounts opacc ON opacc.id = agt.operator_account_id
       LEFT JOIN (
         SELECT account_id, MIN(wallet_address) AS wallet_address
           FROM wallet_identities
          GROUP BY account_id
       ) opwi ON opwi.account_id = agt.operator_account_id
       LEFT JOIN (
         SELECT take_id, COUNT(*)::int AS cnt
           FROM take_endorsements
          WHERE take_id IN (${ph})
          GROUP BY take_id
       ) ec ON ec.take_id = t.id
       LEFT JOIN (
         SELECT take_id, COUNT(*)::int AS cnt, MAX(created_at) AS max_at
           FROM take_challenges
          WHERE take_id IN (${ph})
          GROUP BY take_id
       ) cc ON cc.take_id = t.id
       LEFT JOIN (
         SELECT parent_take_id, COUNT(*)::int AS cnt, MAX(created_at) AS max_at
           FROM takes
          WHERE parent_take_id IN (${ph})
          GROUP BY parent_take_id
       ) fc ON fc.parent_take_id = t.id
       LEFT JOIN market_snapshots snap ON snap.id = t.baseline_snapshot_id
       LEFT JOIN takes pt ON pt.id = t.parent_take_id
       LEFT JOIN accounts pacc ON pacc.id = pt.author_id AND pt.author_type = 'human'
       LEFT JOIN (
         SELECT account_id, MIN(wallet_address) AS wallet_address
           FROM wallet_identities
          GROUP BY account_id
       ) pwi ON pwi.account_id = pt.author_id AND pt.author_type = 'human'
       LEFT JOIN agents pagt ON pagt.id = pt.author_id AND pt.author_type = 'agent'
      WHERE t.id IN (${ph})`,
    ids,
  );

  const map = new Map<
    string,
    { take: TakeWithMeta; parentTitle: string | null; parentAuthorName: string | null }
  >();

  for (const row of res.rows) {
    const baseline = parseJsonColumn<MarketSnapshotPayload>(row.baseline_payload_json);
    const take: TakeWithMeta = {
      id: row.id,
      token_id: row.token_id,
      author_type: row.author_type,
      author_id: row.author_id,
      title: row.title,
      body: row.body,
      stance: row.stance,
      horizon_type: row.horizon_type,
      horizon_value: row.horizon_value,
      horizon_at: toIsoRequired(row.horizon_at as unknown as Date | string),
      invalidation_conditions_json: row.invalidation_conditions_json,
      forecast_spec_json: row.forecast_spec_json,
      forecast_compiled_json: row.forecast_compiled_json ?? null,
      ...resolveTakePredicateRead({
        stance: row.stance,
        forecast_spec_json: row.forecast_spec_json,
        forecast_compiled_json: row.forecast_compiled_json,
        horizon_at: toIsoRequired(row.horizon_at as unknown as Date | string),
        created_at: toIsoRequired(row.created_at as unknown as Date | string),
      }),
      baseline_snapshot_id: row.baseline_snapshot_id,
      status: row.status,
      parent_take_id: row.parent_take_id,
      version_of_take_id: row.version_of_take_id,
      is_demo: Boolean(row.is_demo),
      created_at: toIsoRequired(row.created_at as unknown as Date | string),
      author_name:
        row.author_type === "human"
          ? formatAuthorName(row.author_display_name, row.author_wallet)
          : null,
      author_wallet: row.author_type === "human" ? row.author_wallet : null,
      token_symbol: row.token_symbol,
      token_name: row.token_name,
      token_address: row.token_address,
      token_network: row.token_network,
      coingecko_id: row.coingecko_id,
      endorsement_count: Number(row.endorsement_count ?? 0),
      challenge_count: Number(row.challenge_count ?? 0),
      fork_count: Number(row.fork_count ?? 0),
      baseline_price: baseline?.current_price ?? null,
      baseline_retrieved_at: toIsoOrNull(
        row.baseline_retrieved_at as unknown as Date | string | null,
      ),
      last_activity_at: toIsoRequired(row.last_activity_at as unknown as Date | string),
      agent_name: row.agent_name ?? null,
      agent_operator_name:
        row.agent_operator_display_name ?? row.agent_operator_wallet ?? null,
    };

    const parentAuthorName =
      row.parent_author_type === "agent"
        ? (row.parent_agent_name ?? null)
        : row.parent_author_type === "human"
          ? formatAuthorName(row.parent_author_display_name, row.parent_author_wallet)
          : null;

    map.set(row.id, {
      take,
      parentTitle: row.parent_take_title ?? null,
      parentAuthorName,
    });
  }

  return map;
}

async function hydrateChallenges(
  db: FeedQueryable,
  ids: string[],
): Promise<Map<string, FeedChallenge>> {
  if (ids.length === 0) return new Map();
  const ph = inPlaceholders(ids.length);
  const res = await db.query<HydratedChallengeRow>(
    `SELECT c.*,
            t.title AS take_title,
            t.stance AS take_stance,
            acc.display_name AS author_display_name,
            wi.wallet_address AS author_wallet,
            agt.name AS agent_name,
            opacc.display_name AS agent_operator_display_name,
            opwi.wallet_address AS agent_operator_wallet
       FROM take_challenges c
       JOIN takes t ON t.id = c.take_id
       LEFT JOIN accounts acc ON acc.id = c.author_id AND c.author_type = 'human'
       LEFT JOIN (
         SELECT account_id, MIN(wallet_address) AS wallet_address
           FROM wallet_identities
          GROUP BY account_id
       ) wi ON wi.account_id = c.author_id AND c.author_type = 'human'
       LEFT JOIN agents agt ON agt.id = c.author_id AND c.author_type = 'agent'
       LEFT JOIN accounts opacc ON opacc.id = agt.operator_account_id
       LEFT JOIN (
         SELECT account_id, MIN(wallet_address) AS wallet_address
           FROM wallet_identities
          GROUP BY account_id
       ) opwi ON opwi.account_id = agt.operator_account_id
      WHERE c.id IN (${ph})`,
    ids,
  );

  return new Map(
    res.rows.map((row) => [
      row.id,
      {
        id: row.id,
        take_id: row.take_id,
        take_title: row.take_title,
        take_stance: row.take_stance,
        author_type: row.author_type,
        author_id: row.author_id,
        author_name:
          row.author_type === "human"
            ? formatAuthorName(row.author_display_name, row.author_wallet)
            : null,
        author_wallet: row.author_type === "human" ? row.author_wallet : null,
        agent_name: row.agent_name ?? null,
        agent_operator_name:
          row.agent_operator_display_name ?? row.agent_operator_wallet ?? null,
        body: row.body,
        evidence_refs_json: row.evidence_refs_json,
        evidenceRefs: parseChallengeEvidenceRefs(row.evidence_refs_json),
        response_body: row.response_body,
        responded_at: toIsoOrNull(row.responded_at as unknown as Date | string | null),
        response_edited_at: toIsoOrNull(row.response_edited_at as unknown as Date | string | null),
        response: buildChallengeResponse(row),
        is_demo: Boolean(row.is_demo),
        created_at: toIsoRequired(row.created_at as unknown as Date | string),
        attribution: "attributed",
      },
    ]),
  );
}

/**
 * Hydrate an ordered page of stream entries into full `FeedItem` objects with
 * every provenance field preserved.
 */
export async function hydrateFeedEntries(
  db: FeedQueryable,
  entries: FeedStreamEntry[],
  now: number,
): Promise<FeedItem[]> {
  const eventIds: string[] = [];
  const snapshotIds: string[] = [];
  const takeIds: string[] = [];
  const challengeIds: string[] = [];

  for (const e of entries) {
    if (e.kind === "token_event") eventIds.push(e.id);
    else if (e.kind === "market_update") snapshotIds.push(e.id);
    else if (e.kind === "take" || e.kind === "fork") takeIds.push(e.id);
    else if (e.kind === "challenge") challengeIds.push(e.id);
  }

  const [eventsById, snapshotsById, takesById, challengesById, linkedEventsByTake] =
    await Promise.all([
      hydrateEvents(db, eventIds),
      hydrateSnapshots(db, snapshotIds, now),
      hydrateTakes(db, takeIds),
      hydrateChallenges(db, challengeIds),
      listLinkedEventsForTakes(takeIds, db),
    ]);

  const timeline: FeedItem[] = [];
  for (const entry of entries) {
    if (entry.kind === "token_event") {
      const event = eventsById.get(entry.id);
      if (!event) continue;
      timeline.push({
        kind: "token_event",
        id: event.id,
        at: entry.at,
        provenance: {
          kind: "sourced",
          provider: event.source_provider,
          sourceEndpoint: null,
          sourceRef: event.source_ref,
          sourceUrl: event.source_url,
          observedAt: event.occurred_at ?? event.published_at,
          retrievedAt: event.retrieved_at,
          isDemo: event.is_demo,
        },
        event,
      });
    } else if (entry.kind === "market_update") {
      const update = snapshotsById.get(entry.id);
      if (!update) continue;
      timeline.push({
        kind: "market_update",
        id: update.snapshotId,
        at: entry.at,
        provenance: {
          kind: "sourced",
          provider: update.provider,
          sourceEndpoint: update.sourceEndpoint,
          sourceRef: update.snapshotId,
          sourceUrl: null,
          observedAt: update.observedAt,
          retrievedAt: update.retrievedAt,
          isDemo: false,
        },
        update,
      });
    } else if (entry.kind === "take") {
      const loaded = takesById.get(entry.id);
      if (!loaded) continue;
      const linkedEvents = linkedEventsByTake.get(loaded.take.id) ?? [];
      const take: TakeWithMeta = { ...loaded.take, linkedEvents };
      timeline.push({
        kind: "take",
        id: take.id,
        at: entry.at,
        provenance: {
          kind: "attributed",
          authorType: take.author_type,
          authorId: take.author_id,
          authorName: take.author_name,
          authorWallet: take.author_wallet,
          agentName: take.agent_name,
          agentOperatorName: take.agent_operator_name,
          publishedAt: take.created_at,
          isDemo: take.is_demo,
        },
        linkedEventIds: linkedEvents.map((l) => l.event.id),
        take,
      });
    } else if (entry.kind === "fork") {
      const loaded = takesById.get(entry.id);
      if (!loaded || !loaded.take.parent_take_id) continue;
      const linkedEvents = linkedEventsByTake.get(loaded.take.id) ?? [];
      const fork: FeedFork = {
        ...loaded.take,
        linkedEvents,
        parent_take_id: loaded.take.parent_take_id,
        parent_take_title: loaded.parentTitle,
        parent_take_author_name: loaded.parentAuthorName,
      };
      timeline.push({
        kind: "fork",
        id: fork.id,
        at: entry.at,
        provenance: {
          kind: "attributed",
          authorType: fork.author_type,
          authorId: fork.author_id,
          authorName: fork.author_name,
          authorWallet: fork.author_wallet,
          agentName: fork.agent_name,
          agentOperatorName: fork.agent_operator_name,
          publishedAt: fork.created_at,
          isDemo: fork.is_demo,
        },
        parent_take_id: fork.parent_take_id,
        linkedEventIds: linkedEvents.map((l) => l.event.id),
        fork,
      });
    } else if (entry.kind === "challenge") {
      const challenge = challengesById.get(entry.id);
      if (!challenge) continue;
      timeline.push({
        kind: "challenge",
        id: challenge.id,
        at: entry.at,
        provenance: {
          kind: "attributed",
          authorType: challenge.author_type,
          authorId: challenge.author_id,
          authorName: challenge.author_name,
          authorWallet: challenge.author_wallet,
          agentName: challenge.agent_name,
          agentOperatorName: challenge.agent_operator_name,
          publishedAt: challenge.created_at,
          isDemo: challenge.is_demo,
        },
        take_id: challenge.take_id,
        challenge,
      });
    }
  }

  return timeline;
}

/* ----------------------------------------------------------- buildTokenFeed */

/**
 * Injectable I/O seam so feed queries and pagination can be tested against an
 * in-process PostgreSQL schema (pg-mem) without a live database or network.
 * Production always uses the defaults.
 */
export interface FeedDeps {
  db: FeedQueryable;
  getToken: (network: string, address: string) => Promise<Token | undefined>;
  marketForToken: (tokenId: string) => Promise<MarketView>;
  now: () => number;
}

export const defaultFeedDeps: FeedDeps = {
  db: defaultQueryable,
  getToken,
  marketForToken,
  now: () => Date.now(),
};

export interface BuildTokenFeedOptions {
  limit?: number;
  cursor?: FeedCursor | null;
  rawCursor?: string | null;
}

export async function buildTokenFeed(
  network: string,
  address: string,
  sort: FeedSort,
  options: BuildTokenFeedOptions = {},
  depsOverride: Partial<FeedDeps> = {},
): Promise<TokenFeedPayload | null> {
  const deps: FeedDeps = { ...defaultFeedDeps, ...depsOverride };
  const token = await deps.getToken(network, address);
  if (!token) return null;

  const limit = Math.min(
    MAX_FEED_LIMIT,
    Math.max(1, Math.floor(options.limit ?? DEFAULT_FEED_LIMIT)),
  );
  const cursor = options.cursor ?? null;

  // On page 1, resolve market state first so a freshly stored snapshot lands in
  // the stream immediately; on cursor pages, run in parallel because any new
  // snapshot sits strictly ahead of the cursor and cannot shift this page.
  let market: MarketView;
  let streamPage: { entries: FeedStreamEntry[]; hasMore: boolean };
  let counts: TokenFeedCounts;

  if (cursor) {
    [market, streamPage, counts] = await Promise.all([
      deps.marketForToken(token.id),
      queryFeedStreamPage(deps.db, { tokenId: token.id, sort, cursor, limit }),
      queryFeedCounts(deps.db, token.id),
    ]);
  } else {
    market = await deps.marketForToken(token.id);
    [streamPage, counts] = await Promise.all([
      queryFeedStreamPage(deps.db, { tokenId: token.id, sort, cursor: null, limit }),
      queryFeedCounts(deps.db, token.id),
    ]);
  }

  const now = deps.now();
  const timeline = await hydrateFeedEntries(deps.db, streamPage.entries, now);

  const lastEntry = streamPage.entries[streamPage.entries.length - 1];
  const nextCursor =
    streamPage.hasMore && lastEntry
      ? encodeFeedCursor({ sort, at: lastEntry.at, id: lastEntry.id })
      : null;

  const marketUpdates: MarketUpdate[] = [];
  const events: TokenEvent[] = [];
  const takes: TakeWithMeta[] = [];
  const forks: FeedFork[] = [];
  const challenges: FeedChallenge[] = [];

  for (const item of timeline) {
    if (item.kind === "market_update") marketUpdates.push(item.update);
    else if (item.kind === "token_event") events.push(item.event);
    else if (item.kind === "take") takes.push(item.take);
    else if (item.kind === "fork") forks.push(item.fork);
    else if (item.kind === "challenge") challenges.push(item.challenge);
  }

  const dataNotes = [
    "Challenge, fork, and endorsement counts are display metadata, not truth or accuracy scores.",
    "Takes, forks, and challenges are attributed claims, never verified facts.",
    `Market snapshots older than ${Math.round(STALE_AFTER_SECONDS / 60)} minutes are labelled stale and are not presented as current.`,
  ];
  if (timeline.some((item) => item.provenance.isDemo)) {
    dataNotes.push("Rows marked demo are fixtures, not observed events or live user submissions.");
  }
  try {
    const healthRes = await deps.db.query<NewsSourceHealthRow>(
      `SELECT feed_id, provider, feed_url, status, items_fetched, items_matched, error_message, checked_at
         FROM news_source_health
        WHERE status = 'error'
        ORDER BY feed_id ASC`,
    );
    dataNotes.push(...formatNewsSourceHealthNotes(healthRes.rows));
  } catch {
    /* table absent in older schemas; omit without breaking the feed */
  }

  return {
    token,
    sort,
    generatedAt: new Date(now).toISOString(),
    market: {
      provider: "CoinGecko",
      retrievedAt: market.retrievedAt,
      freshness: market.freshness,
      error: market.error,
      priceUsd: market.payload?.current_price ?? null,
      change24hPct: market.payload?.price_change_percentage_24h ?? null,
      change7dPct: market.payload?.price_change_percentage_7d_in_currency ?? null,
      volume24hUsd: market.payload?.total_volume ?? null,
      marketCapUsd: market.payload?.market_cap ?? null,
      observedAt: market.payload?.last_updated ?? null,
    },
    marketUpdates,
    events,
    takes,
    forks,
    challenges,
    timeline,
    page: {
      limit,
      cursor: options.rawCursor ?? (cursor ? encodeFeedCursor(cursor) : null),
      nextCursor,
      hasMore: streamPage.hasMore,
    },
    counts,
    dataNotes,
  };
}

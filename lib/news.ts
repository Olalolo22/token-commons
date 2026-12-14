import { createHash } from "node:crypto";
import type { QueryResultRow } from "pg";
import { resolveChatCompletionsUrl } from "./agent/model";
import { execute as dbExecute, nowIso, query as dbQuery } from "./db";
import { insertTokenEvent, type InsertTokenEventInput } from "./repo";
import type { Token, TokenEventType } from "./types";

/**
 * News layering: route real publisher headlines into `token_events`, never
 * write or summarize them (PRODUCT §1, §8, §11; ARCH §3; D-012; #26).
 *
 * Five non-negotiable rules:
 *   1. Real RSS feeds only (verified reachable: The Defiant, Cointelegraph, Decrypt).
 *   2. The model routes — it never writes. Stored `title` is ALWAYS the exact
 *      publisher headline, and `summary` is ALWAYS `null` (no article-body
 *      republishing or AI summaries).
 *   3. Every match carries `{ token, why }` where `why` MUST appear verbatim as
 *      a substring of the headline. Any match whose `why` is not a verbatim
 *      substring is rejected — killing invention in one rule.
 *   4. Prefer false negatives: uncertain matches are dropped.
 *   5. Feed outages are recorded in `news_source_health` and surfaced as a
 *      source-health note rather than silently rendering an empty timeline.
 */

export interface NewsFeedSource {
  id: string;
  provider: string;
  url: string;
}

export const DEFAULT_NEWS_FEEDS: readonly NewsFeedSource[] = [
  { id: "thedefiant", provider: "The Defiant", url: "https://thedefiant.io/api/feed" },
  { id: "cointelegraph", provider: "Cointelegraph", url: "https://cointelegraph.com/rss" },
  { id: "decrypt", provider: "Decrypt", url: "https://decrypt.co/feed" },
];

export interface ParsedRssArticle {
  feedId: string;
  provider: string;
  title: string;
  url: string;
  urlHash: string;
  publishedAt: string | null;
}

export interface RawNewsMatch {
  index: number;
  token: string;
  why: string;
}

export interface ValidatedNewsMatch {
  article: ParsedRssArticle;
  token: Token;
  why: string;
  matchedBy: string;
}

export interface NewsClassifier {
  matchedBy: string;
  classify(input: {
    articles: ParsedRssArticle[];
    tokens: Token[];
  }): Promise<RawNewsMatch[]>;
}

export interface NewsSourceHealthRow {
  feed_id: string;
  provider: string;
  feed_url: string;
  status: "ok" | "error";
  items_fetched: number;
  items_matched: number;
  error_message: string | null;
  checked_at: string;
}

/* ----------------------------------------------------------- RSS/Atom parse */

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function firstTagContent(block: string, tagNames: string[]): string | null {
  for (const tag of tagNames) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
    const m = re.exec(block);
    if (m?.[1]) {
      const cleaned = decodeXmlEntities(m[1]);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

function extractAtomLink(block: string): string | null {
  const m = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  return m?.[1] ? decodeXmlEntities(m[1]) : null;
}

function normalizeHttpUrl(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

function parsePubDate(raw: string | null): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function hashArticleUrl(url: string): string {
  return createHash("sha256").update(url.trim(), "utf8").digest("hex").slice(0, 32);
}

/**
 * Parse RSS 2.0 (`<item>`) or Atom (`<entry>`) XML into publisher headlines +
 * canonical links + timestamps. Intentionally ignores article bodies.
 */
export function parseRssFeedXml(xml: string, source: NewsFeedSource): ParsedRssArticle[] {
  const blocks: string[] = [];
  for (const re of [/<item\b[^>]*>([\s\S]*?)<\/item>/gi, /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi]) {
    for (const m of xml.matchAll(re)) {
      if (m[1]) blocks.push(m[1]);
    }
    if (blocks.length > 0) break;
  }

  const seenUrls = new Set<string>();
  const out: ParsedRssArticle[] = [];

  for (const block of blocks) {
    const title = firstTagContent(block, ["title"]);
    const rawLink = firstTagContent(block, ["link"]) ?? extractAtomLink(block);
    const url = normalizeHttpUrl(rawLink);
    if (!title || !url || seenUrls.has(url)) continue;
    seenUrls.add(url);

    const rawDate = firstTagContent(block, ["pubDate", "published", "updated", "dc:date"]);
    out.push({
      feedId: source.id,
      provider: source.provider,
      title: title.slice(0, 280),
      url,
      urlHash: hashArticleUrl(url),
      publishedAt: parsePubDate(rawDate),
    });
  }

  return out;
}

/* ------------------------------------------------- verbatim-why verification */

export type MatchValidationResult =
  | { ok: true; match: ValidatedNewsMatch }
  | { ok: false; reason: string };

/**
 * Enforce the single anti-invention rule from #26:
 *   - `token` must belong to the fixed target token set.
 *   - `why` must be a non-empty **verbatim substring** of the article headline.
 *
 * Any paraphrased, inferred, or invented `why` is rejected immediately.
 */
export function validateNewsMatch(input: {
  raw: RawNewsMatch;
  articles: ParsedRssArticle[];
  tokens: Token[];
  matchedBy: string;
}): MatchValidationResult {
  const { raw, articles, tokens, matchedBy } = input;
  if (!Number.isInteger(raw.index) || raw.index < 0 || raw.index >= articles.length) {
    return { ok: false, reason: `article index ${String(raw.index)} out of range` };
  }
  const article = articles[raw.index];

  const tokenQuery = typeof raw.token === "string" ? raw.token.trim().toUpperCase() : "";
  if (!tokenQuery) return { ok: false, reason: "missing token" };

  const token = tokens.find(
    (t) =>
      t.symbol.toUpperCase() === tokenQuery ||
      t.id.toUpperCase() === tokenQuery ||
      t.name.toUpperCase() === tokenQuery,
  );
  if (!token) {
    return { ok: false, reason: `token "${raw.token}" is not in the fixed token set` };
  }

  const why = typeof raw.why === "string" ? raw.why.trim() : "";
  if (why.length < 2) {
    return { ok: false, reason: "why must be a non-empty verbatim quote from the headline" };
  }
  if (!article.title.includes(why)) {
    return {
      ok: false,
      reason: `why "${why}" does not appear verbatim in headline "${article.title}"`,
    };
  }

  return {
    ok: true,
    match: {
      article,
      token,
      why,
      matchedBy,
    },
  };
}

/** Conservative event_type tag derived strictly from the real headline. */
export function inferNewsEventType(headline: string): TokenEventType {
  if (/\b(hack(?:ed)?|exploit(?:ed)?|breach|vulnerab\w*|drain(?:ed)?|phish\w*)\b/i.test(headline)) {
    return "security";
  }
  if (/\b(governance|dao|proposal|vote|voting)\b/i.test(headline)) {
    return "governance";
  }
  if (/\b(listing|listed|delist\w*)\b/i.test(headline)) {
    return "listing";
  }
  if (/\b(upgrade|mainnet|v\d+|release|launch(?:es|ed)?|protocol)\b/i.test(headline)) {
    return "protocol_update";
  }
  return "other";
}

/* --------------------------------------------------------------- classifiers */

const RULES_PATTERNS: Record<string, RegExp[]> = {
  SOL: [/\bSolana\b/i, /\$SOL\b/, /\bSOL\b/],
  JUP: [/\bJupiter\s+(?:DEX|Exchange|DAO|Aggregator|Solana|token|airdrop|JUP)\b/i, /\$JUP\b/, /\bJUP\b/],
  JTO: [/\bJito\b/i, /\$JTO\b/, /\bJTO\b/],
  PYTH: [/\bPyth\b/i, /\$PYTH\b/, /\bPYTH\b/],
  HNT: [/\bHelium\b/i, /\$HNT\b/, /\bHNT\b/],
};

/**
 * Conservative deterministic fallback classifier (`matched_by = "rules"`).
 * Always returns the exact verbatim regex match from the headline as `why`.
 */
export const rulesNewsClassifier: NewsClassifier = {
  matchedBy: "rules",
  async classify({ articles, tokens }) {
    const matches: RawNewsMatch[] = [];
    for (let i = 0; i < articles.length; i++) {
      const title = articles[i].title;
      for (const token of tokens) {
        const sym = token.symbol.toUpperCase();
        const patterns = RULES_PATTERNS[sym] ?? [
          new RegExp(`\\$${sym}\\b`),
          new RegExp(`\\b${token.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"),
        ];
        for (const re of patterns) {
          const m = re.exec(title);
          if (m?.[0]) {
            matches.push({ index: i, token: sym, why: m[0] });
            break;
          }
        }
      }
    }
    return matches;
  },
};

const NEWS_ROUTER_SYSTEM_PROMPT = [
  "You are a strict headline router for Token Commons.",
  "You NEVER write news or summaries. You ONLY decide whether each real publisher headline is specifically about one of the listed tokens.",
  "Rules:",
  "1. Only match a headline if it is clearly and specifically about one of the listed tokens.",
  "2. Prefer false negatives: if a headline is generic crypto news or you are unsure, omit it.",
  "3. For every match, `why` MUST be an exact, verbatim substring copied character-for-character from that headline.",
  "4. Never paraphrase, never summarize, never invent text.",
  'Return strictly one JSON object: {"matches":[{"index":0,"token":"SOL","why":"exact substring from headline"}]}',
].join("\n");

/**
 * LLM headline router (`matched_by = "model:<modelId>"`) reusing the repo's
 * OpenAI-compatible adapter configuration (`AGENT_MODEL_*`).
 */
export function openAiNewsClassifier(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): NewsClassifier {
  const url = resolveChatCompletionsUrl(opts.baseUrl);
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const doFetch = opts.fetchImpl ?? fetch;

  return {
    matchedBy: `model:${opts.model}`,
    async classify({ articles, tokens }) {
      if (articles.length === 0 || tokens.length === 0) return [];

      const tokenList = tokens.map((t) => `${t.symbol} (${t.name})`).join(", ");
      const headlineLines = articles.map((a, idx) => `${idx}: ${a.title}`).join("\n");
      const userPrompt = [
        `Target tokens: ${tokenList}`,
        "",
        "Headlines:",
        headlineLines,
        "",
        "Return JSON with only clear, specific matches and verbatim `why` substrings.",
      ].join("\n");

      const res = await doFetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opts.apiKey}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: opts.model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: NEWS_ROUTER_SYSTEM_PROMPT },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`news router endpoint ${res.status}: ${body.slice(0, 160)}`);
      }
      const json = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
      };
      const text = json.choices?.[0]?.message?.content ?? "";
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start === -1 || end === -1 || end < start) return [];
      const parsed = JSON.parse(text.slice(start, end + 1)) as { matches?: unknown };
      if (!Array.isArray(parsed.matches)) return [];

      const out: RawNewsMatch[] = [];
      for (const item of parsed.matches) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        if (
          typeof obj.index === "number" &&
          typeof obj.token === "string" &&
          typeof obj.why === "string"
        ) {
          out.push({ index: obj.index, token: obj.token, why: obj.why });
        }
      }
      return out;
    },
  };
}

export function resolveNewsClassifier(
  env: Record<string, string | undefined> = process.env,
): NewsClassifier {
  const key = env.AGENT_MODEL_API_KEY?.trim();
  const baseUrl = env.AGENT_MODEL_BASE_URL?.trim();
  const model = env.AGENT_MODEL_ID?.trim();
  if (key && baseUrl && model) {
    return openAiNewsClassifier({ baseUrl, apiKey: key, model });
  }
  return rulesNewsClassifier;
}

/* ----------------------------------------------------- persistence & ingest */

export interface NewsQueryable {
  query: <T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ) => Promise<T[]>;
  execute: (sql: string, params?: unknown[]) => Promise<number>;
}

const defaultNewsDb: NewsQueryable = {
  query: dbQuery,
  execute: dbExecute,
};

export async function recordNewsSourceHealth(
  entry: {
    feedId: string;
    provider: string;
    feedUrl: string;
    status: "ok" | "error";
    itemsFetched: number;
    itemsMatched: number;
    errorMessage: string | null;
    checkedAt?: string;
  },
  db: NewsQueryable = defaultNewsDb,
): Promise<void> {
  const checkedAt = entry.checkedAt ?? nowIso();
  const updated = await db.execute(
    `UPDATE news_source_health
        SET provider = $2,
            feed_url = $3,
            status = $4,
            items_fetched = $5,
            items_matched = $6,
            error_message = $7,
            checked_at = $8
      WHERE feed_id = $1`,
    [
      entry.feedId,
      entry.provider,
      entry.feedUrl,
      entry.status,
      entry.itemsFetched,
      entry.itemsMatched,
      entry.errorMessage ? entry.errorMessage.slice(0, 300) : null,
      checkedAt,
    ],
  );
  if (updated === 0) {
    await db.execute(
      `INSERT INTO news_source_health
         (feed_id, provider, feed_url, status, items_fetched, items_matched, error_message, checked_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        entry.feedId,
        entry.provider,
        entry.feedUrl,
        entry.status,
        entry.itemsFetched,
        entry.itemsMatched,
        entry.errorMessage ? entry.errorMessage.slice(0, 300) : null,
        checkedAt,
      ],
    );
  }
}

export async function listNewsSourceHealth(
  db: NewsQueryable = defaultNewsDb,
): Promise<NewsSourceHealthRow[]> {
  try {
    const rows = await db.query<
      Omit<NewsSourceHealthRow, "checked_at"> & { checked_at: Date | string }
    >(
      `SELECT feed_id, provider, feed_url, status, items_fetched, items_matched, error_message, checked_at
         FROM news_source_health
        ORDER BY feed_id ASC`,
    );
    return rows.map((r) => ({
      ...r,
      items_fetched: Number(r.items_fetched),
      items_matched: Number(r.items_matched),
      checked_at: r.checked_at instanceof Date ? r.checked_at.toISOString() : String(r.checked_at),
    }));
  } catch {
    return [];
  }
}

/**
 * Render degraded news-feed health rows into concise timeline `dataNotes` lines
 * so an RSS outage is visible as source health rather than an empty feed (#26).
 */
export function formatNewsSourceHealthNotes(rows: NewsSourceHealthRow[]): string[] {
  const degraded = rows.filter((r) => r.status === "error");
  if (degraded.length === 0) return [];
  return degraded.map(
    (r) =>
      `News source health: ${r.provider} RSS unavailable${
        r.error_message ? ` (${r.error_message.slice(0, 80)})` : ""
      } — remaining sources unaffected.`,
  );
}

export interface FeedIngestOutcome {
  feedId: string;
  provider: string;
  status: "ok" | "error";
  itemsFetched: number;
  itemsMatched: number;
  rejectedMatches: number;
  error: string | null;
}

export interface NewsIngestReport {
  matchedBy: string;
  inserted: number;
  skippedDuplicates: number;
  rejectedMatches: number;
  feeds: FeedIngestOutcome[];
}

export interface NewsIngestDeps {
  feeds: readonly NewsFeedSource[];
  classifier: NewsClassifier;
  fetchFeedXml: (feed: NewsFeedSource) => Promise<string>;
  insertEvent: (input: InsertTokenEventInput) => Promise<boolean>;
  db: NewsQueryable;
  now: () => string;
}

async function defaultFetchFeedXml(feed: NewsFeedSource): Promise<string> {
  const res = await fetch(feed.url, {
    headers: {
      accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
      "user-agent": "TokenCommonsNewsRouter/1.0",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.text();
}

/**
 * Ingest real RSS headlines across all configured feeds, classify with strict
 * verbatim-`why` verification, record feed health, and persist deduplicated
 * `token_events` rows with `summary: null` (never model-written prose).
 */
export async function ingestNewsForTokens(
  tokens: Token[],
  depsOverride: Partial<NewsIngestDeps> = {},
): Promise<NewsIngestReport> {
  const mainnetTokens = tokens.filter((t) => t.network === "solana-mainnet-beta");
  const deps: NewsIngestDeps = {
    feeds: DEFAULT_NEWS_FEEDS,
    classifier: resolveNewsClassifier(),
    fetchFeedXml: defaultFetchFeedXml,
    insertEvent: insertTokenEvent,
    db: defaultNewsDb,
    now: nowIso,
    ...depsOverride,
  };

  let inserted = 0;
  let skippedDuplicates = 0;
  let totalRejected = 0;
  const feedOutcomes: FeedIngestOutcome[] = [];

  for (const feed of deps.feeds) {
    let articles: ParsedRssArticle[] = [];
    try {
      const xml = await deps.fetchFeedXml(feed);
      articles = parseRssFeedXml(xml, feed);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await recordNewsSourceHealth(
        {
          feedId: feed.id,
          provider: feed.provider,
          feedUrl: feed.url,
          status: "error",
          itemsFetched: 0,
          itemsMatched: 0,
          errorMessage: message,
          checkedAt: deps.now(),
        },
        deps.db,
      );
      feedOutcomes.push({
        feedId: feed.id,
        provider: feed.provider,
        status: "error",
        itemsFetched: 0,
        itemsMatched: 0,
        rejectedMatches: 0,
        error: message,
      });
      continue;
    }

    let rawMatches: RawNewsMatch[] = [];
    try {
      rawMatches = await deps.classifier.classify({ articles, tokens: mainnetTokens });
    } catch (err) {
      const message = `classifier error: ${err instanceof Error ? err.message : String(err)}`;
      await recordNewsSourceHealth(
        {
          feedId: feed.id,
          provider: feed.provider,
          feedUrl: feed.url,
          status: "error",
          itemsFetched: articles.length,
          itemsMatched: 0,
          errorMessage: message,
          checkedAt: deps.now(),
        },
        deps.db,
      );
      feedOutcomes.push({
        feedId: feed.id,
        provider: feed.provider,
        status: "error",
        itemsFetched: articles.length,
        itemsMatched: 0,
        rejectedMatches: 0,
        error: message,
      });
      continue;
    }

    let feedMatched = 0;
    let feedRejected = 0;
    const seenPairs = new Set<string>();

    for (const raw of rawMatches) {
      const checked = validateNewsMatch({
        raw,
        articles,
        tokens: mainnetTokens,
        matchedBy: deps.classifier.matchedBy,
      });
      if (!checked.ok) {
        feedRejected += 1;
        totalRejected += 1;
        continue;
      }

      const { article, token, why, matchedBy } = checked.match;
      const pairKey = `${token.id}:${article.urlHash}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      feedMatched += 1;
      const wrote = await deps.insertEvent({
        tokenId: token.id,
        eventType: inferNewsEventType(article.title),
        title: article.title,
        // Never generate or store a model-written summary of the article body (#26).
        summary: null,
        sourceProvider: article.provider,
        sourceRef: `rss:${article.urlHash}`,
        sourceUrl: article.url,
        occurredAt: article.publishedAt,
        publishedAt: article.publishedAt,
        matchedBy,
        payload: {
          feed_id: article.feedId,
          feed_url: feed.url,
          url_hash: article.urlHash,
          matched_by: matchedBy,
          why,
        },
        isDemo: false,
      });
      if (wrote) inserted += 1;
      else skippedDuplicates += 1;
    }

    await recordNewsSourceHealth(
      {
        feedId: feed.id,
        provider: feed.provider,
        feedUrl: feed.url,
        status: "ok",
        itemsFetched: articles.length,
        itemsMatched: feedMatched,
        errorMessage: null,
        checkedAt: deps.now(),
      },
      deps.db,
    );

    feedOutcomes.push({
      feedId: feed.id,
      provider: feed.provider,
      status: "ok",
      itemsFetched: articles.length,
      itemsMatched: feedMatched,
      rejectedMatches: feedRejected,
      error: null,
    });
  }

  return {
    matchedBy: deps.classifier.matchedBy,
    inserted,
    skippedDuplicates,
    rejectedMatches: totalRejected,
    feeds: feedOutcomes,
  };
}

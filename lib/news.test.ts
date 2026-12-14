import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newDb } from "pg-mem";
import {
  formatNewsSourceHealthNotes,
  ingestNewsForTokens,
  listNewsSourceHealth,
  parseRssFeedXml,
  rulesNewsClassifier,
  validateNewsMatch,
  type NewsClassifier,
  type NewsFeedSource,
  type NewsQueryable,
} from "./news";
import type { InsertTokenEventInput } from "./repo";
import type { Token } from "./types";

/**
 * News layering tests (PRODUCT §1, §8, §11; ARCH §3; #26).
 *
 * Verifies:
 *   - RSS 2.0 and Atom feeds parse publisher headlines, canonical URLs, and
 *     publication timestamps while never extracting/generating article summaries.
 *   - Every match's `why` MUST appear verbatim in the headline; any paraphrased
 *     or invented `why` is rejected.
 *   - Stored `token_events` rows keep exact publisher text, `summary = null`,
 *     `matched_by`, and deduplicate on `(token_id, source_provider, source_ref)`.
 *   - A feed outage records `news_source_health.status = 'error'` without
 *     aborting healthy feeds, and surfaces a source-health note for the timeline.
 */

const SOL_TOKEN: Token = {
  id: "tok_sol",
  network: "solana-mainnet-beta",
  address: "So11111111111111111111111111111111111111112",
  symbol: "SOL",
  name: "Solana",
  coingecko_id: "solana",
  decimals: 9,
  metadata_source: "seed",
  is_demo: false,
};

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

const FEED_DEFIANT: NewsFeedSource = {
  id: "thedefiant",
  provider: "The Defiant",
  url: "https://thedefiant.io/api/feed",
};

const FEED_DECRYPT: NewsFeedSource = {
  id: "decrypt",
  provider: "Decrypt",
  url: "https://decrypt.co/feed",
};

const SAMPLE_RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>The Defiant</title>
    <item>
      <title><![CDATA[Investigators trace $9.86M Solana exploit across bridge wallets]]></title>
      <link>https://thedefiant.io/news/defi/solana-exploit-trace</link>
      <pubDate>Sun, 13 Dec 2026 14:20:00 GMT</pubDate>
      <description><![CDATA[Long publisher body text that must never be copied or summarized.]]></description>
    </item>
    <item>
      <title>Jupiter DEX Governance Opens Vote on Fee Switch &amp; JUP Staking</title>
      <link>https://thedefiant.io/news/defi/jupiter-fee-vote</link>
      <pubDate>Sun, 13 Dec 2026 11:00:00 GMT</pubDate>
    </item>
    <item>
      <title>Bitcoin ETF inflows slow ahead of FOMC meeting</title>
      <link>https://thedefiant.io/news/markets/btc-etf-fomc</link>
      <pubDate>Sun, 13 Dec 2026 09:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

const SAMPLE_ATOM_XML = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>Solana validator client Firedancer ships testnet release</title>
    <link href="https://decrypt.co/solana-firedancer-release" />
    <published>2026-12-13T16:00:00Z</published>
  </entry>
</feed>`;

test("parseRssFeedXml parses RSS 2.0 and Atom items with publisher headline, link, timestamp, and URL hash", () => {
  const rssItems = parseRssFeedXml(SAMPLE_RSS_XML, FEED_DEFIANT);
  assert.equal(rssItems.length, 3);
  assert.equal(
    rssItems[0].title,
    "Investigators trace $9.86M Solana exploit across bridge wallets",
  );
  assert.equal(rssItems[0].url, "https://thedefiant.io/news/defi/solana-exploit-trace");
  assert.equal(rssItems[0].publishedAt, "2026-12-13T14:20:00.000Z");
  assert.equal(rssItems[0].urlHash.length, 32);
  assert.equal(
    rssItems[1].title,
    "Jupiter DEX Governance Opens Vote on Fee Switch & JUP Staking",
  );

  const atomItems = parseRssFeedXml(SAMPLE_ATOM_XML, FEED_DECRYPT);
  assert.equal(atomItems.length, 1);
  assert.equal(atomItems[0].url, "https://decrypt.co/solana-firedancer-release");
  assert.equal(atomItems[0].publishedAt, "2026-12-13T16:00:00.000Z");
});

test("validateNewsMatch accepts verbatim `why` substrings and rejects paraphrased or invented `why`", () => {
  const articles = parseRssFeedXml(SAMPLE_RSS_XML, FEED_DEFIANT);
  const tokens = [SOL_TOKEN, JUP_TOKEN];

  // Exact verbatim substring from headline -> accepted
  const good = validateNewsMatch({
    raw: { index: 0, token: "SOL", why: "$9.86M Solana exploit" },
    articles,
    tokens,
    matchedBy: "model:glm-5.3-flash",
  });
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.match.token.id, SOL_TOKEN.id);
    assert.equal(good.match.why, "$9.86M Solana exploit");
  }

  // Paraphrased / invented `why` (not verbatim in headline) -> rejected!
  const paraphrased = validateNewsMatch({
    raw: { index: 0, token: "SOL", why: "Solana suffered a $9.86M hack" },
    articles,
    tokens,
    matchedBy: "model:glm-5.3-flash",
  });
  assert.equal(paraphrased.ok, false);
  if (!paraphrased.ok) assert.match(paraphrased.reason, /verbatim/i);

  // Unknown token -> rejected
  const unknownToken = validateNewsMatch({
    raw: { index: 2, token: "BTC", why: "Bitcoin ETF" },
    articles,
    tokens,
    matchedBy: "model:glm-5.3-flash",
  });
  assert.equal(unknownToken.ok, false);
});

test("rulesNewsClassifier matches token-specific headlines with verbatim quotes and ignores unrelated BTC news", async () => {
  const articles = parseRssFeedXml(SAMPLE_RSS_XML, FEED_DEFIANT);
  const matches = await rulesNewsClassifier.classify({
    articles,
    tokens: [SOL_TOKEN, JUP_TOKEN],
  });

  assert.equal(matches.length, 2);
  for (const raw of matches) {
    const checked = validateNewsMatch({
      raw,
      articles,
      tokens: [SOL_TOKEN, JUP_TOKEN],
      matchedBy: rulesNewsClassifier.matchedBy,
    });
    assert.equal(checked.ok, true);
  }
  assert.equal(matches.some((m) => m.index === 2), false, "BTC headline must not match SOL/JUP");
});

test("ingestNewsForTokens stores verbatim publisher headlines with null summary, rejects bad `why`, dedupes, and logs feed outages", async () => {
  const mem = newDb();
  const schema = fs.readFileSync(path.join(process.cwd(), "lib", "schema.sql"), "utf8");
  mem.public.none(schema);
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();

  const db: NewsQueryable = {
    query: async (sql, params = []) => (await pool.query(sql, params)).rows,
    execute: async (sql, params = []) => (await pool.query(sql, params)).rowCount ?? 0,
  };

  for (const t of [SOL_TOKEN, JUP_TOKEN]) {
    await db.execute(
      `INSERT INTO tokens (id, network, address, symbol, name, coingecko_id, decimals, metadata_source, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [t.id, t.network, t.address, t.symbol, t.name, t.coingecko_id, t.decimals, t.metadata_source, t.is_demo],
    );
  }

  let seq = 0;
  const insertEvent = async (e: InsertTokenEventInput): Promise<boolean> => {
    if (e.sourceRef) {
      const existing = await db.query<{ id: string }>(
        "SELECT id FROM token_events WHERE token_id = $1 AND source_provider = $2 AND source_ref = $3 LIMIT 1",
        [e.tokenId, e.sourceProvider, e.sourceRef],
      );
      if (existing.length > 0) return false;
    }
    seq += 1;
    await db.execute(
      `INSERT INTO token_events
         (id, token_id, event_type, title, summary, source_provider, source_ref, source_url,
          occurred_at, published_at, retrieved_at, payload_json, matched_by, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)`,
      [
        `evt_news_${seq}`,
        e.tokenId,
        e.eventType,
        e.title,
        e.summary,
        e.sourceProvider,
        e.sourceRef,
        e.sourceUrl,
        e.occurredAt,
        e.publishedAt,
        "2026-12-14T12:00:00.000Z",
        JSON.stringify(e.payload),
        e.matchedBy ?? null,
        e.isDemo,
      ],
    );
    return true;
  };

  // Mock LLM classifier returns 1 valid verbatim match + 1 invented/paraphrased `why` match
  const mockLlmClassifier: NewsClassifier = {
    matchedBy: "model:test-router",
    async classify() {
      return [
        { index: 0, token: "SOL", why: "$9.86M Solana exploit" },
        { index: 1, token: "JUP", why: "Jupiter wants to share fees with holders" }, // NOT verbatim -> must be rejected!
      ];
    },
  };

  const fetchFeedXml = async (feed: NewsFeedSource) => {
    if (feed.id === "thedefiant") return SAMPLE_RSS_XML;
    throw new Error("HTTP 503");
  };

  const first = await ingestNewsForTokens([SOL_TOKEN, JUP_TOKEN], {
    feeds: [FEED_DEFIANT, FEED_DECRYPT],
    classifier: mockLlmClassifier,
    fetchFeedXml,
    insertEvent,
    db,
    now: () => "2026-12-14T12:00:00.000Z",
  });

  assert.equal(first.inserted, 1);
  assert.equal(first.rejectedMatches, 1, "non-verbatim why must be rejected");
  assert.equal(first.feeds.length, 2);
  assert.equal(first.feeds[0].status, "ok");
  assert.equal(first.feeds[1].status, "error");

  // Verify stored row has exact publisher headline, null summary, and matched_by
  const stored = await db.query<{
    title: string;
    summary: string | null;
    source_provider: string;
    source_url: string;
    matched_by: string | null;
    event_type: string;
  }>("SELECT title, summary, source_provider, source_url, matched_by, event_type FROM token_events");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].title, "Investigators trace $9.86M Solana exploit across bridge wallets");
  assert.equal(stored[0].summary, null, "no model-written summary may ever be stored");
  assert.equal(stored[0].source_provider, "The Defiant");
  assert.equal(stored[0].source_url, "https://thedefiant.io/news/defi/solana-exploit-trace");
  assert.equal(stored[0].matched_by, "model:test-router");
  assert.equal(stored[0].event_type, "security");

  // Verify feed outage recorded in news_source_health and formatted as a source-health note
  const health = await listNewsSourceHealth(db);
  assert.equal(health.length, 2);
  const notes = formatNewsSourceHealthNotes(health);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Decrypt RSS unavailable.*HTTP 503/);

  // Second run deduplicates cleanly (0 new inserts, 1 skipped duplicate)
  const second = await ingestNewsForTokens([SOL_TOKEN, JUP_TOKEN], {
    feeds: [FEED_DEFIANT, FEED_DECRYPT],
    classifier: mockLlmClassifier,
    fetchFeedXml,
    insertEvent,
    db,
    now: () => "2026-12-14T12:05:00.000Z",
  });
  assert.equal(second.inserted, 0);
  assert.equal(second.skippedDuplicates, 1);

  await pool.end();
});

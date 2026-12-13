import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DataType, newDb } from "pg-mem";
import {
  buildTokenFeed,
  decodeFeedCursor,
  DEFAULT_FEED_LIMIT,
  encodeFeedCursor,
  FEED_STREAM_ACTIVE_SQL,
  FEED_STREAM_LATEST_SQL,
  MAX_FEED_LIMIT,
  parseFeedQueryParams,
  type DecodeCursorResult,
  type FeedDeps,
  type FeedQueryable,
} from "./feed";
import type { MarketView } from "./market";
import type { Token } from "./types";

/**
 * Token feed payload tests (PRODUCT §8 layer 2, §10 #1; ARCHITECTURE §4, §5; D-017; #14).
 *
 * Every database test runs the real `lib/schema.sql` and the exact SQL queries
 * from `lib/feed.ts` inside an in-process PostgreSQL instance (pg-mem) so
 * keyset pagination, multi-kind hydration, provenance preservation, and
 * endorsement/support exclusion are verified against the real storage path.
 */

const SCHEMA_SQL = fs.readFileSync(path.join(process.cwd(), "lib", "schema.sql"), "utf8");
const REPO_SRC = fs.readFileSync(path.join(process.cwd(), "lib", "repo.ts"), "utf8");

const TOKEN_1: Token = {
  id: "tok_sol",
  network: "solana-mainnet-beta",
  address: "So11111111111111111111111111111111111111112",
  symbol: "SOL",
  name: "Solana",
  coingecko_id: "solana",
  decimals: 9,
  metadata_source: "coingecko",
  is_demo: false,
};

const TOKEN_2: Token = {
  id: "tok_jup",
  network: "solana-mainnet-beta",
  address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  symbol: "JUP",
  name: "Jupiter",
  coingecko_id: "jupiter-exchange-solana",
  decimals: 6,
  metadata_source: "coingecko",
  is_demo: false,
};

const FIXED_NOW = Date.parse("2026-12-12T16:00:00.000Z");

const STUB_MARKET: MarketView = {
  payload: {
    id: "solana",
    symbol: "sol",
    name: "Solana",
    current_price: 142.08,
    market_cap: 70_000_000_000,
    market_cap_rank: 5,
    fully_diluted_valuation: 80_000_000_000,
    total_volume: 3_200_000_000,
    high_24h: 145.0,
    low_24h: 138.0,
    price_change_percentage_24h: 2.4,
    price_change_percentage_7d_in_currency: 6.1,
    circulating_supply: 490_000_000,
    total_supply: 580_000_000,
    max_supply: null,
    ath: 293.31,
    ath_change_percentage: -51.5,
    last_updated: "2026-12-12T15:58:00.000Z",
  },
  retrievedAt: "2026-12-12T15:59:00.000Z",
  freshness: "cached",
  error: null,
};

async function createFeedDb(): Promise<{ db: FeedQueryable; deps: Partial<FeedDeps> }> {
  const mem = newDb();
  // Register the two standard PostgreSQL UTC formatting functions used by the
  // keyset stream query so pg-mem executes the exact production SQL text.
  mem.public.registerFunction({
    name: "timezone",
    args: [DataType.text, DataType.timestamptz],
    returns: DataType.timestamp,
    implementation: (_tz: string, d: Date) => d,
  });
  mem.public.registerFunction({
    name: "to_char",
    args: [DataType.timestamp, DataType.text],
    returns: DataType.text,
    implementation: (d: Date) => d.toISOString(),
  });
  mem.public.none(SCHEMA_SQL);

  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  const client = (await pool.connect()) as unknown as FeedQueryable;

  for (const tok of [TOKEN_1, TOKEN_2]) {
    await client.query(
      `INSERT INTO tokens (id, network, address, symbol, name, coingecko_id, decimals, metadata_source, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        tok.id,
        tok.network,
        tok.address,
        tok.symbol,
        tok.name,
        tok.coingecko_id,
        tok.decimals,
        tok.metadata_source,
        tok.is_demo,
      ],
    );
  }

  await client.query("INSERT INTO accounts (id, display_name) VALUES ('acc_ada', 'Ada')");
  await client.query("INSERT INTO accounts (id, display_name) VALUES ('acc_bo', NULL)");
  await client.query("INSERT INTO accounts (id, display_name) VALUES ('acc_op', 'Operator')");
  // Give Ada two verified wallets (mainnet + devnet) to confirm hydration never
  // duplicates a Take or Challenge row for multi-wallet accounts.
  await client.query(
    `INSERT INTO wallet_identities (id, account_id, network, wallet_address, verified_at, is_payout_wallet)
     VALUES ('wid_ada_1','acc_ada','solana-mainnet-beta','7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU','2026-12-01T00:00:00.000Z',true),
            ('wid_ada_2','acc_ada','solana-devnet','9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM','2026-12-02T00:00:00.000Z',true),
            ('wid_bo_1','acc_bo','solana-mainnet-beta','3xJjKzCkFbLmMkUzLhNcz4eZQ2RZk1oRnY5aQf6zXy7b','2026-12-01T00:00:00.000Z',true),
            ('wid_op_1','acc_op','solana-mainnet-beta','5xOpWalletAddress1111111111111111111111111111','2026-12-01T00:00:00.000Z',true)`,
  );
  await client.query(
    `INSERT INTO agents (id, name, operator_account_id, description, model_label, is_demo)
     VALUES ('agt_1', 'Commons Analyst', 'acc_op', 'Bounded analyst', 'stub', false)`,
  );

  const deps: Partial<FeedDeps> = {
    db: client,
    getToken: async (network, address) =>
      [TOKEN_1, TOKEN_2].find((t) => t.network === network && t.address === address),
    marketForToken: async () => STUB_MARKET,
    now: () => FIXED_NOW,
  };

  return { db: client, deps };
}

async function insertSnapshotRow(
  db: FeedQueryable,
  args: { id: string; tokenId?: string; price?: number; retrievedAt: string; observedAt?: string | null },
) {
  await db.query(
    `INSERT INTO market_snapshots (id, token_id, provider, payload_json, observed_at, retrieved_at, source_endpoint)
     VALUES ($1,$2,'CoinGecko',$3::jsonb,$4,$5,'/coins/markets?ids=solana')`,
    [
      args.id,
      args.tokenId ?? TOKEN_1.id,
      JSON.stringify({
        current_price: args.price ?? 142.08,
        price_change_percentage_24h: 2.4,
        total_volume: 3_200_000_000,
        market_cap: 70_000_000_000,
      }),
      args.observedAt ?? args.retrievedAt,
      args.retrievedAt,
    ],
  );
}

async function insertEventRow(
  db: FeedQueryable,
  args: {
    id: string;
    tokenId?: string;
    title?: string;
    occurredAt?: string | null;
    publishedAt?: string | null;
    retrievedAt: string;
    isDemo?: boolean;
  },
) {
  await db.query(
    `INSERT INTO token_events
       (id, token_id, event_type, title, summary, source_provider, source_ref, source_url,
        occurred_at, published_at, retrieved_at, is_demo)
     VALUES ($1,$2,'security',$3,'Verified at slot 123','Solana RPC',$4,'https://explorer.solana.com/address/So11',$5,$6,$7,$8)`,
    [
      args.id,
      args.tokenId ?? TOKEN_1.id,
      args.title ?? `Event ${args.id}`,
      `rpc:${args.id}`,
      args.occurredAt ?? null,
      args.publishedAt ?? null,
      args.retrievedAt,
      args.isDemo ?? false,
    ],
  );
}

async function insertTakeRow(
  db: FeedQueryable,
  args: {
    id: string;
    tokenId?: string;
    authorType?: "human" | "agent";
    authorId?: string;
    title?: string;
    stance?: "bullish" | "bearish" | "neutral";
    parentTakeId?: string | null;
    baselineSnapshotId?: string | null;
    createdAt: string;
    isDemo?: boolean;
  },
) {
  await db.query(
    `INSERT INTO takes
       (id, token_id, author_type, author_id, title, body, stance, horizon_type, horizon_value,
        horizon_at, invalidation_conditions_json, baseline_snapshot_id, status, parent_take_id, is_demo, created_at)
     VALUES ($1,$2,$3,$4,$5,'Thesis body text',$6,'timestamp','2027-01-01T00:00:00.000Z','2027-01-01T00:00:00.000Z',
             '["Daily close below range low"]'::jsonb,$7,'open',$8,$9,$10)`,
    [
      args.id,
      args.tokenId ?? TOKEN_1.id,
      args.authorType ?? "human",
      args.authorId ?? "acc_ada",
      args.title ?? `Take ${args.id}`,
      args.stance ?? "bullish",
      args.baselineSnapshotId ?? null,
      args.parentTakeId ?? null,
      args.isDemo ?? false,
      args.createdAt,
    ],
  );
}

async function insertChallengeRow(
  db: FeedQueryable,
  args: {
    id: string;
    takeId: string;
    authorType?: "human" | "agent";
    authorId?: string;
    body?: string;
    createdAt: string;
    isDemo?: boolean;
  },
) {
  await db.query(
    `INSERT INTO take_challenges (id, take_id, author_type, author_id, body, evidence_refs_json, is_demo, created_at)
     VALUES ($1,$2,$3,$4,$5,'[]'::jsonb,$6,$7)`,
    [
      args.id,
      args.takeId,
      args.authorType ?? "human",
      args.authorId ?? "acc_bo",
      args.body ?? `Challenge ${args.id}`,
      args.isDemo ?? false,
      args.createdAt,
    ],
  );
}

/* ------------------------------------------- five kinds & provenance fields */

test("a page of the feed carries all five kinds with lineage and provenance intact", async () => {
  const { db, deps } = await createFeedDb();

  await insertSnapshotRow(db, {
    id: "snap_01",
    price: 142.08,
    retrievedAt: "2026-12-12T15:50:00.000Z",
    observedAt: "2026-12-12T15:49:00.000Z",
  });
  await insertEventRow(db, {
    id: "evt_01",
    title: "Mint authority revoked",
    occurredAt: "2026-12-12T15:40:00.000Z",
    retrievedAt: "2026-12-12T15:41:00.000Z",
  });
  await insertTakeRow(db, {
    id: "take_root_01",
    authorId: "acc_ada",
    title: "SOL holds range low",
    baselineSnapshotId: "snap_01",
    createdAt: "2026-12-12T15:10:00.000Z",
  });
  await insertTakeRow(db, {
    id: "take_fork_01",
    authorId: "acc_bo",
    title: "Fork: longer horizon on range low",
    parentTakeId: "take_root_01",
    baselineSnapshotId: "snap_01",
    createdAt: "2026-12-12T15:20:00.000Z",
  });
  await insertChallengeRow(db, {
    id: "chal_human_01",
    takeId: "take_root_01",
    authorType: "human",
    authorId: "acc_bo",
    body: "Spot volume alone does not establish seller exhaustion.",
    createdAt: "2026-12-12T15:30:00.000Z",
  });
  await insertChallengeRow(db, {
    id: "chal_agent_01",
    takeId: "take_fork_01",
    authorType: "agent",
    authorId: "agt_1",
    body: "Horizon extends past the observed snapshot window.",
    createdAt: "2026-12-12T15:35:00.000Z",
  });
  // Unrelated token rows must never leak into SOL's feed or counts.
  await insertTakeRow(db, {
    id: "take_other_tok",
    tokenId: TOKEN_2.id,
    createdAt: "2026-12-12T15:59:00.000Z",
  });

  const feed = await buildTokenFeed(TOKEN_1.network, TOKEN_1.address, "latest", { limit: 25 }, deps);
  assert.ok(feed);

  // All 5 kinds appear on the page, ordered newest-first, with zero duplicate rows.
  assert.equal(feed.timeline.length, 6);
  const kinds = new Set(feed.timeline.map((i) => i.kind));
  assert.deepEqual(
    kinds,
    new Set(["token_event", "market_update", "take", "fork", "challenge"]),
  );
  assert.deepEqual(
    feed.timeline.map((i) => i.id),
    ["snap_01", "evt_01", "chal_agent_01", "chal_human_01", "take_fork_01", "take_root_01"],
  );

  // Market update provenance preserved.
  const marketItem = feed.timeline.find((i) => i.kind === "market_update");
  assert.ok(marketItem && marketItem.kind === "market_update");
  assert.equal(marketItem.provenance.kind, "sourced");
  assert.equal(marketItem.provenance.provider, "CoinGecko");
  assert.equal(marketItem.provenance.sourceEndpoint, "/coins/markets?ids=solana");
  assert.equal(marketItem.provenance.observedAt, "2026-12-12T15:49:00.000Z");
  assert.equal(marketItem.provenance.retrievedAt, "2026-12-12T15:50:00.000Z");
  assert.equal(marketItem.update.priceUsd, 142.08);
  assert.equal(marketItem.update.stale, false);

  // Token event provenance preserved.
  const eventItem = feed.timeline.find((i) => i.kind === "token_event");
  assert.ok(eventItem && eventItem.kind === "token_event");
  assert.equal(eventItem.provenance.kind, "sourced");
  assert.equal(eventItem.provenance.provider, "Solana RPC");
  assert.equal(eventItem.provenance.sourceRef, "rpc:evt_01");
  assert.equal(eventItem.provenance.sourceUrl, "https://explorer.solana.com/address/So11");
  assert.equal(eventItem.event.occurred_at, "2026-12-12T15:40:00.000Z");
  assert.equal(eventItem.event.retrieved_at, "2026-12-12T15:41:00.000Z");

  // Fork carries parent_take_id and parent lineage metadata directly in the stream.
  const forkItem = feed.timeline.find((i) => i.kind === "fork");
  assert.ok(forkItem && forkItem.kind === "fork");
  assert.equal(forkItem.parent_take_id, "take_root_01");
  assert.equal(forkItem.fork.parent_take_id, "take_root_01");
  assert.equal(forkItem.fork.parent_take_title, "SOL holds range low");
  assert.equal(forkItem.fork.parent_take_author_name, "Ada");
  assert.equal(forkItem.fork.author_name, "3xJj…Xy7b");
  assert.equal(forkItem.provenance.kind, "attributed");

  // Human challenge carries take_id, author, and is attributed — never "verified".
  const humanChallenge = feed.timeline.find(
    (i) => i.kind === "challenge" && i.id === "chal_human_01",
  );
  assert.ok(humanChallenge && humanChallenge.kind === "challenge");
  assert.equal(humanChallenge.take_id, "take_root_01");
  assert.equal(humanChallenge.challenge.take_id, "take_root_01");
  assert.equal(humanChallenge.challenge.take_title, "SOL holds range low");
  assert.equal(humanChallenge.challenge.author_type, "human");
  assert.equal(humanChallenge.challenge.author_id, "acc_bo");
  assert.equal(humanChallenge.challenge.author_name, "3xJj…Xy7b");
  assert.equal(humanChallenge.challenge.attribution, "attributed");
  assert.equal(humanChallenge.provenance.kind, "attributed");
  assert.doesNotMatch(JSON.stringify(humanChallenge), /"verified"/i);

  // Agent challenge carries agent name and disclosed operator.
  const agentChallenge = feed.timeline.find(
    (i) => i.kind === "challenge" && i.id === "chal_agent_01",
  );
  assert.ok(agentChallenge && agentChallenge.kind === "challenge");
  assert.equal(agentChallenge.take_id, "take_fork_01");
  assert.equal(agentChallenge.challenge.author_type, "agent");
  assert.equal(agentChallenge.challenge.agent_name, "Commons Analyst");
  assert.equal(agentChallenge.challenge.agent_operator_name, "Operator");
  assert.equal(agentChallenge.provenance.kind, "attributed");

  // Counts cover the whole token (excluding TOKEN_2).
  assert.deepEqual(feed.counts, {
    rootTakes: 1,
    forks: 1,
    challenges: 2,
    events: 1,
    marketUpdates: 1,
    endorsements: 0,
  });
  assert.equal(feed.page.hasMore, false);
  assert.equal(feed.page.nextCursor, null);
});

/* ------------------------------------------- 200-item keyset pagination */

async function seed200MixedItems(db: FeedQueryable): Promise<string[]> {
  // Base root Takes (40) + forks (40) + challenges (40) + events (40) + snapshots (40) = 200 items.
  // Deliberately create timestamp ties every 10th index so the `(at, id)` tie-breaker
  // is exercised across page boundaries.
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
  const ids: string[] = [];

  for (let i = 0; i < 40; i += 1) {
    const step = i * 5;
    const ts = (offset: number) => {
      // Every 2nd group shares an exact timestamp between two consecutive items.
      const bucket = i % 2 === 0 && offset === 4 ? step + 3 : step + offset;
      return new Date(baseMs + bucket * 60_000).toISOString();
    };

    const takeId = `take_${String(i).padStart(3, "0")}`;
    const forkId = `fork_${String(i).padStart(3, "0")}`;
    const chalId = `chal_${String(i).padStart(3, "0")}`;
    const evtId = `evt_${String(i).padStart(3, "0")}`;
    const snapId = `snap_${String(i).padStart(3, "0")}`;

    await insertTakeRow(db, { id: takeId, createdAt: ts(0) });
    await insertTakeRow(db, { id: forkId, parentTakeId: takeId, createdAt: ts(1) });
    await insertChallengeRow(db, { id: chalId, takeId, createdAt: ts(2) });
    await insertEventRow(db, { id: evtId, occurredAt: ts(3), retrievedAt: ts(3) });
    await insertSnapshotRow(db, { id: snapId, retrievedAt: ts(4) });

    ids.push(takeId, forkId, chalId, evtId, snapId);
  }
  return ids;
}

test("paging a 200-item feed with items inserted mid-page yields every original item exactly once", async () => {
  const { db, deps } = await createFeedDb();
  const originalIds = await seed200MixedItems(db);
  assert.equal(originalIds.length, 200);

  const seen: string[] = [];
  let cursorStr: string | null = null;
  let pages = 0;

  while (true) {
    const currentCursor: string | null = cursorStr;
    const decoded: DecodeCursorResult | null = currentCursor
      ? decodeFeedCursor(currentCursor, "latest")
      : null;
    if (decoded) assert.equal(decoded.ok, true);

    const feed = await buildTokenFeed(
      TOKEN_1.network,
      TOKEN_1.address,
      "latest",
      {
        limit: 25,
        cursor: decoded && decoded.ok ? decoded.cursor : null,
        rawCursor: currentCursor,
      },
      deps,
    );
    assert.ok(feed);
    pages += 1;
    for (const item of feed.timeline) seen.push(item.id);

    // Mid-page insertions after page 1 and page 4 at the top of the stream
    // (where offset pagination would duplicate boundary items).
    if (pages === 1) {
      await insertTakeRow(db, {
        id: "take_inserted_after_p1",
        createdAt: "2026-12-12T15:55:00.000Z",
      });
      await insertChallengeRow(db, {
        id: "chal_inserted_after_p1",
        takeId: "take_inserted_after_p1",
        createdAt: "2026-12-12T15:56:00.000Z",
      });
    }
    if (pages === 4) {
      await insertEventRow(db, {
        id: "evt_inserted_after_p4",
        occurredAt: "2026-12-12T15:57:00.000Z",
        retrievedAt: "2026-12-12T15:57:00.000Z",
      });
    }

    if (!feed.page.hasMore) {
      assert.equal(feed.page.nextCursor, null);
      break;
    }
    assert.ok(feed.page.nextCursor);
    cursorStr = feed.page.nextCursor;
    assert.ok(pages < 20, "pagination must terminate");
  }

  assert.equal(pages, 8);
  assert.equal(seen.length, 200, "must yield all 200 original items with zero duplicates");
  assert.equal(new Set(seen).size, 200, "every yielded id must be unique");
  assert.deepEqual([...seen].sort(), [...originalIds].sort());
});

test("paging a 200-item feed with an item inserted behind the cursor yields all 201 items once", async () => {
  const { db, deps } = await createFeedDb();
  const originalIds = await seed200MixedItems(db);

  const seen: string[] = [];
  let cursorStr: string | null = null;
  let pages = 0;
  const insertedId = "evt_inserted_in_tail";

  while (true) {
    const currentCursor: string | null = cursorStr;
    const decoded: DecodeCursorResult | null = currentCursor
      ? decodeFeedCursor(currentCursor, "latest")
      : null;
    const feed = await buildTokenFeed(
      TOKEN_1.network,
      TOKEN_1.address,
      "latest",
      {
        limit: 30,
        cursor: decoded && decoded.ok ? decoded.cursor : null,
        rawCursor: currentCursor,
      },
      deps,
    );
    assert.ok(feed);
    pages += 1;
    for (const item of feed.timeline) seen.push(item.id);

    // Insert a backdated event that falls strictly behind Page 1's cursor.
    if (pages === 1) {
      await insertEventRow(db, {
        id: insertedId,
        occurredAt: "2026-12-01T00:00:30.000Z",
        retrievedAt: "2026-12-01T00:00:30.000Z",
      });
    }

    if (!feed.page.hasMore) break;
    cursorStr = feed.page.nextCursor;
  }

  assert.equal(seen.length, 201);
  assert.equal(new Set(seen).size, 201);
  assert.deepEqual([...seen].sort(), [...originalIds, insertedId].sort());
});

test("exact timestamp ties across a page boundary split deterministically on id", async () => {
  const { db, deps } = await createFeedDb();
  const sameTime = "2026-12-12T15:00:00.000Z";

  await insertTakeRow(db, { id: "take_a", createdAt: sameTime });
  await insertTakeRow(db, { id: "take_b", createdAt: sameTime });
  await insertTakeRow(db, { id: "fork_a", parentTakeId: "take_a", createdAt: sameTime });
  await insertChallengeRow(db, { id: "chal_a", takeId: "take_a", createdAt: sameTime });
  await insertEventRow(db, { id: "evt_a", occurredAt: sameTime, retrievedAt: sameTime });
  await insertSnapshotRow(db, { id: "snap_a", retrievedAt: sameTime });
  await insertSnapshotRow(db, { id: "snap_b", retrievedAt: sameTime });

  const collected: string[] = [];
  let cursorStr: string | null = null;
  const pageSizes: number[] = [];

  while (true) {
    const currentCursor: string | null = cursorStr;
    const decoded: DecodeCursorResult | null = currentCursor
      ? decodeFeedCursor(currentCursor, "latest")
      : null;
    const feed = await buildTokenFeed(
      TOKEN_1.network,
      TOKEN_1.address,
      "latest",
      {
        limit: 3,
        cursor: decoded && decoded.ok ? decoded.cursor : null,
        rawCursor: currentCursor,
      },
      deps,
    );
    assert.ok(feed);
    pageSizes.push(feed.timeline.length);
    for (const item of feed.timeline) collected.push(item.id);
    if (!feed.page.hasMore) break;
    cursorStr = feed.page.nextCursor;
  }

  assert.deepEqual(pageSizes, [3, 3, 1]);
  assert.deepEqual(collected, ["take_b", "take_a", "snap_b", "snap_a", "fork_a", "evt_a", "chal_a"]);
});

test("paging a 200-item feed under sort=active with mid-page insert yields every original item once", async () => {
  const { db, deps } = await createFeedDb();
  const originalIds = await seed200MixedItems(db);

  const seen: string[] = [];
  let cursorStr: string | null = null;
  let pages = 0;

  while (true) {
    const currentCursor: string | null = cursorStr;
    const decoded: DecodeCursorResult | null = currentCursor
      ? decodeFeedCursor(currentCursor, "active")
      : null;
    const feed = await buildTokenFeed(
      TOKEN_1.network,
      TOKEN_1.address,
      "active",
      {
        limit: 25,
        cursor: decoded && decoded.ok ? decoded.cursor : null,
        rawCursor: currentCursor,
      },
      deps,
    );
    assert.ok(feed);
    pages += 1;
    for (const item of feed.timeline) seen.push(item.id);

    if (pages === 2) {
      await insertTakeRow(db, {
        id: "take_active_mid_insert",
        createdAt: "2026-12-12T15:58:00.000Z",
      });
    }

    if (!feed.page.hasMore) break;
    cursorStr = feed.page.nextCursor;
    assert.ok(pages < 20);
  }

  assert.equal(seen.length, 200);
  assert.equal(new Set(seen).size, 200);
  assert.deepEqual([...seen].sort(), [...originalIds].sort());
});

test("an empty token feed returns empty collections and hasMore=false", async () => {
  const { deps } = await createFeedDb();
  const feed = await buildTokenFeed(TOKEN_1.network, TOKEN_1.address, "latest", {}, deps);
  assert.ok(feed);
  assert.deepEqual(feed.timeline, []);
  assert.deepEqual(feed.takes, []);
  assert.deepEqual(feed.forks, []);
  assert.deepEqual(feed.challenges, []);
  assert.deepEqual(feed.events, []);
  assert.deepEqual(feed.marketUpdates, []);
  assert.deepEqual(feed.page, {
    limit: DEFAULT_FEED_LIMIT,
    cursor: null,
    nextCursor: null,
    hasMore: false,
  });
  assert.deepEqual(feed.counts, {
    rootTakes: 0,
    forks: 0,
    challenges: 0,
    events: 0,
    marketUpdates: 0,
    endorsements: 0,
  });
});

/* ----------------------- sort=active & no endorsement/support in ordering */

test("endorsements and confirmed support never affect sort=active or sort=latest ordering (D-017)", async () => {
  const { db, deps } = await createFeedDb();

  await insertTakeRow(db, { id: "take_older", authorId: "acc_ada", createdAt: "2026-12-12T10:00:00.000Z" });
  await insertTakeRow(db, { id: "take_newer", authorId: "acc_bo", createdAt: "2026-12-12T11:00:00.000Z" });

  // Pile endorsements and confirmed support onto take_older at much newer timestamps.
  await db.query(
    `INSERT INTO take_endorsements (take_id, account_id, created_at)
     VALUES ('take_older', 'acc_bo', '2026-12-12T14:00:00.000Z'),
            ('take_older', 'acc_op', '2026-12-12T14:05:00.000Z')`,
  );
  await db.query(
    `INSERT INTO support_intents
       (id, payer_account_id, payer_wallet_address, target_type, target_take_id,
        recipient_account_id, recipient_wallet_address, network, token_mint,
        amount_atomic, status, tx_signature, created_at, confirmed_at)
     VALUES ('sup_1', 'acc_bo', '3xJjKzCkFbLmMkUzLhNcz4eZQ2RZk1oRnY5aQf6zXy7b',
             'take', 'take_older', 'acc_ada', '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
             'solana-devnet', 'Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr',
             999000000, 'confirmed', 'sig_confirmed_1',
             '2026-12-12T14:30:00.000Z', '2026-12-12T14:31:00.000Z')`,
  );

  const activeBefore = await buildTokenFeed(TOKEN_1.network, TOKEN_1.address, "active", {}, deps);
  const latestBefore = await buildTokenFeed(TOKEN_1.network, TOKEN_1.address, "latest", {}, deps);
  assert.ok(activeBefore && latestBefore);

  assert.deepEqual(
    activeBefore.timeline.map((i) => i.id),
    ["take_newer", "take_older"],
    "endorsements and support must not bump an older Take in sort=active",
  );
  assert.deepEqual(
    latestBefore.timeline.map((i) => i.id),
    ["take_newer", "take_older"],
  );

  // Display metadata still reports the endorsements honestly.
  assert.equal(activeBefore.counts.endorsements, 2);
  const olderItem = activeBefore.timeline.find((i) => i.id === "take_older");
  assert.ok(olderItem && olderItem.kind === "take");
  assert.equal(olderItem.take.endorsement_count, 2);
  assert.equal(olderItem.take.last_activity_at, "2026-12-12T10:00:00.000Z");

  // Real activity — a challenge on take_older — DOES bump take_older in sort=active,
  // while sort=latest keeps take_older at its publication time.
  await insertChallengeRow(db, {
    id: "chal_bump",
    takeId: "take_older",
    createdAt: "2026-12-12T12:00:00.000Z",
  });

  const activeAfterChallenge = await buildTokenFeed(TOKEN_1.network, TOKEN_1.address, "active", {}, deps);
  const latestAfterChallenge = await buildTokenFeed(TOKEN_1.network, TOKEN_1.address, "latest", {}, deps);
  assert.ok(activeAfterChallenge && latestAfterChallenge);

  assert.deepEqual(
    activeAfterChallenge.timeline.map((i) => i.id),
    ["take_older", "chal_bump", "take_newer"],
  );
  assert.deepEqual(
    latestAfterChallenge.timeline.map((i) => i.id),
    ["chal_bump", "take_newer", "take_older"],
  );

  // Real activity — a fork of take_newer — bumps take_newer above take_older in sort=active.
  await insertTakeRow(db, {
    id: "fork_bump",
    parentTakeId: "take_newer",
    createdAt: "2026-12-12T13:00:00.000Z",
  });

  const activeAfterFork = await buildTokenFeed(TOKEN_1.network, TOKEN_1.address, "active", {}, deps);
  assert.ok(activeAfterFork);
  assert.deepEqual(
    activeAfterFork.timeline.map((i) => i.id),
    ["take_newer", "fork_bump", "take_older", "chal_bump"],
  );

  // Real activity — a new sourced event — lands at the top of sort=active.
  await insertEventRow(db, {
    id: "evt_new",
    occurredAt: "2026-12-12T15:00:00.000Z",
    retrievedAt: "2026-12-12T15:00:00.000Z",
  });
  const activeAfterEvent = await buildTokenFeed(TOKEN_1.network, TOKEN_1.address, "active", {}, deps);
  assert.ok(activeAfterEvent);
  assert.equal(activeAfterEvent.timeline[0]?.id, "evt_new");
});

test("no ordering SQL path references an endorsement or support table or column", () => {
  assert.doesNotMatch(FEED_STREAM_LATEST_SQL, /endorsement|support_intent/i);
  assert.doesNotMatch(FEED_STREAM_ACTIVE_SQL, /endorsement|support_intent/i);

  // Guard TAKE_META_SELECT.last_activity_at in lib/repo.ts too.
  const match = REPO_SRC.match(/GREATEST\([\s\S]*?AS last_activity_at/);
  assert.ok(match, "expected last_activity_at expression in lib/repo.ts");
  assert.doesNotMatch(match[0], /endorsement|support_intent/i);
});

/* ------------------------------------------- cursor & query validation */

test("opaque cursor round-trips and refuses malformed or mismatched-sort tokens", () => {
  const encoded = encodeFeedCursor({
    sort: "latest",
    at: "2026-12-12T15:00:00.123456Z",
    id: "take_abc",
  });
  assert.equal(encoded.includes("take_abc"), false, "cursor is opaque");

  const ok = decodeFeedCursor(encoded, "latest");
  assert.deepEqual(ok, {
    ok: true,
    cursor: {
      v: 1,
      sort: "latest",
      at: "2026-12-12T15:00:00.123456Z",
      id: "take_abc",
    },
  });

  const wrongSort = decodeFeedCursor(encoded, "active");
  assert.equal(wrongSort.ok, false);

  for (const bad of ["", "   ", "not!valid!base64", Buffer.from("{}").toString("base64url")]) {
    assert.equal(decodeFeedCursor(bad).ok, false);
  }
});

test("parseFeedQueryParams validates sort, limit, and cursor strictly", () => {
  const defaults = parseFeedQueryParams(new URLSearchParams());
  assert.deepEqual(defaults, {
    ok: true,
    sort: "latest",
    limit: DEFAULT_FEED_LIMIT,
    cursor: null,
    rawCursor: null,
  });

  const maxOk = parseFeedQueryParams(new URLSearchParams(`sort=active&limit=${MAX_FEED_LIMIT}`));
  assert.equal(maxOk.ok, true);
  if (maxOk.ok) {
    assert.equal(maxOk.sort, "active");
    assert.equal(maxOk.limit, MAX_FEED_LIMIT);
  }

  for (const qs of [
    "sort=popular",
    "limit=0",
    "limit=-1",
    `limit=${MAX_FEED_LIMIT + 1}`,
    "limit=12.5",
    "limit=abc",
    "cursor=garbage",
  ]) {
    const res = parseFeedQueryParams(new URLSearchParams(qs));
    assert.equal(res.ok, false, `expected '${qs}' to be rejected`);
  }

  const latestCursor = encodeFeedCursor({
    sort: "latest",
    at: "2026-12-12T15:00:00.000Z",
    id: "take_1",
  });
  assert.equal(
    parseFeedQueryParams(new URLSearchParams(`sort=active&cursor=${latestCursor}`)).ok,
    false,
    "a latest cursor must be refused for sort=active",
  );
  assert.equal(
    parseFeedQueryParams(new URLSearchParams(`sort=latest&cursor=${latestCursor}`)).ok,
    true,
  );
});

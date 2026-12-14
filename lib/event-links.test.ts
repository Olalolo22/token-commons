import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { DataType, newDb } from "pg-mem";
import {
  listLinkedEventsForTake,
  validateTakeEventLinks,
  type EventLinksQueryable,
} from "./event-links";
import { buildTokenFeed, type FeedQueryable } from "./feed";
import type { MarketView } from "./market";
import { insertTakeTx, type CreateTakeInput } from "./repo";
import { CreateTakeSchema, MAX_TAKE_EVENT_LINKS } from "./take-input";
import type { Token } from "./types";

/**
 * Take-to-event link tests (ARCHITECTURE §3 `take_event_links`; D-012; PRODUCT §8; #18).
 *
 * Runs against the real `lib/schema.sql` in pg-mem to prove:
 *   - Many-to-many in both directions: two Takes link the same event, and one
 *     Take links two events, both surviving a refresh with providers and
 *     timestamps intact across Take and feed read models.
 *   - Cross-token links are refused.
 *   - Missing events, duplicate links on the same Take, and >8 links are refused.
 */

const SCHEMA_SQL = fs.readFileSync(path.join(process.cwd(), "lib", "schema.sql"), "utf8");

const TOKEN_SOL: Token = {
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

const TOKEN_JUP: Token = {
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

const STUB_MARKET: MarketView = {
  payload: null,
  retrievedAt: null,
  freshness: "unavailable",
  error: null,
};

async function createDb(): Promise<Pick<PoolClient, "query"> & EventLinksQueryable & FeedQueryable> {
  const mem = newDb();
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
  const db = (await pool.connect()) as unknown as Pick<PoolClient, "query"> &
    EventLinksQueryable &
    FeedQueryable;

  for (const tok of [TOKEN_SOL, TOKEN_JUP]) {
    await db.query(
      `INSERT INTO tokens (id, network, address, symbol, name, coingecko_id, decimals, metadata_source, is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [tok.id, tok.network, tok.address, tok.symbol, tok.name, tok.coingecko_id, tok.decimals, tok.metadata_source, tok.is_demo],
    );
  }
  await db.query("INSERT INTO accounts (id, display_name) VALUES ('acc_1', 'Ada'), ('acc_2', 'Bo')");

  await db.query(
    `INSERT INTO token_events
       (id, token_id, event_type, title, summary, source_provider, source_ref, source_url,
        occurred_at, published_at, retrieved_at, is_demo)
     VALUES
       ('evt_sol_1','tok_sol','security','Mint authority revoked','Verified at slot 100','Solana RPC','rpc:1','https://explorer.solana.com/address/sol','2026-12-12T10:00:00.000Z',NULL,'2026-12-12T10:01:00.000Z',false),
       ('evt_sol_2','tok_sol','protocol_update','Validator client v2.1 release','Client update note','CoinGecko','cg:status:2','https://www.coingecko.com/en/coins/solana','2026-12-12T11:00:00.000Z','2026-12-12T11:00:00.000Z','2026-12-12T11:05:00.000Z',false),
       ('evt_jup_1','tok_jup','governance','JUP DAO vote closed','DAO record','CoinGecko','cg:status:jup','https://www.coingecko.com/en/coins/jupiter-exchange-solana','2026-12-12T11:30:00.000Z','2026-12-12T11:30:00.000Z','2026-12-12T11:35:00.000Z',false)`,
  );

  return db;
}

function makeTake(over: Partial<CreateTakeInput> = {}): CreateTakeInput {
  return {
    tokenId: TOKEN_SOL.id,
    authorType: "human",
    authorId: "acc_1",
    title: "SOL range thesis grounded in on-chain events",
    body: "Detailed thesis body explaining how the cited events support the declared view.",
    stance: "bullish",
    horizonAt: "2027-01-01T00:00:00.000Z",
    invalidationConditions: ["Daily close below range low"],
    forecast: null,
    baselineSnapshotId: null,
    evidence: [],
    eventLinks: [],
    ...over,
  };
}

test("many-to-many in both directions survives refresh with event providers and feed edges intact", async () => {
  const db = await createDb();

  // Take 1 links TWO events (evt_sol_1 + evt_sol_2).
  const check1 = await validateTakeEventLinks({
    tokenId: TOKEN_SOL.id,
    eventLinks: [
      { eventId: "evt_sol_1", relationship: "supports" },
      { eventId: "evt_sol_2", relationship: "context" },
    ],
    db,
  });
  assert.equal(check1.ok, true);
  if (!check1.ok) return;

  await insertTakeTx(
    db,
    makeTake({ authorId: "acc_1", eventLinks: check1.links }),
    "take_1",
    "2026-12-12T12:00:00.000Z",
  );

  // Take 2 links the SAME event (evt_sol_1) with a contrasting relationship.
  const check2 = await validateTakeEventLinks({
    tokenId: TOKEN_SOL.id,
    eventLinks: [{ eventId: "evt_sol_1", relationship: "contradicts" }],
    db,
  });
  assert.equal(check2.ok, true);
  if (!check2.ok) return;

  await insertTakeTx(
    db,
    makeTake({
      authorId: "acc_2",
      stance: "bearish",
      title: "SOL event does not resolve fee compression",
      eventLinks: check2.links,
    }),
    "take_2",
    "2026-12-12T12:30:00.000Z",
  );

  // Read back Take 1: two linked events with full provenance intact.
  const take1Events = await listLinkedEventsForTake("take_1", db);
  assert.equal(take1Events.length, 2);
  assert.deepEqual(
    take1Events.map((l) => ({
      id: l.event.id,
      rel: l.relationship,
      provider: l.event.source_provider,
      retrievedAt: l.event.retrieved_at,
    })),
    [
      {
        id: "evt_sol_1",
        rel: "supports",
        provider: "Solana RPC",
        retrievedAt: "2026-12-12T10:01:00.000Z",
      },
      {
        id: "evt_sol_2",
        rel: "context",
        provider: "CoinGecko",
        retrievedAt: "2026-12-12T11:05:00.000Z",
      },
    ],
  );

  // Read back Take 2: shares evt_sol_1 with its own relationship.
  const take2Events = await listLinkedEventsForTake("take_2", db);
  assert.equal(take2Events.length, 1);
  assert.equal(take2Events[0]?.event.id, "evt_sol_1");
  assert.equal(take2Events[0]?.relationship, "contradicts");
  assert.equal(take2Events[0]?.event.source_provider, "Solana RPC");

  // Feed payload carries linkedEventIds and linkedEvents on both Take items.
  const feed = await buildTokenFeed(
    TOKEN_SOL.network,
    TOKEN_SOL.address,
    "latest",
    { limit: 25 },
    {
      db,
      getToken: async () => TOKEN_SOL,
      marketForToken: async () => STUB_MARKET,
      now: () => Date.parse("2026-12-12T13:00:00.000Z"),
    },
  );
  assert.ok(feed);

  const feedTake1 = feed.timeline.find((i) => i.kind === "take" && i.id === "take_1");
  const feedTake2 = feed.timeline.find((i) => i.kind === "take" && i.id === "take_2");
  assert.ok(feedTake1 && feedTake1.kind === "take");
  assert.ok(feedTake2 && feedTake2.kind === "take");
  assert.deepEqual(feedTake1.linkedEventIds, ["evt_sol_1", "evt_sol_2"]);
  assert.deepEqual(feedTake2.linkedEventIds, ["evt_sol_1"]);
  assert.equal(feedTake1.take.linkedEvents?.[0]?.event.source_provider, "Solana RPC");
  assert.equal(feedTake1.take.linkedEvents?.[1]?.event.source_provider, "CoinGecko");
});

test("cross-token, missing, duplicate, and >8 event links are refused", async () => {
  const db = await createDb();

  // Cross-token event (JUP event on a SOL Take) -> refused 400.
  const crossToken = await validateTakeEventLinks({
    tokenId: TOKEN_SOL.id,
    eventLinks: [{ eventId: "evt_jup_1", relationship: "context" }],
    db,
  });
  assert.equal(crossToken.ok, false);
  if (!crossToken.ok) {
    assert.equal(crossToken.status, 400);
    assert.equal(crossToken.code, "cross_token_event_link");
  }

  // Missing event -> refused 404.
  const missing = await validateTakeEventLinks({
    tokenId: TOKEN_SOL.id,
    eventLinks: [{ eventId: "evt_missing", relationship: "supports" }],
    db,
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.status, 404);
    assert.equal(missing.code, "event_not_found");
  }

  // Duplicate event id on same Take -> refused 400.
  const dup = await validateTakeEventLinks({
    tokenId: TOKEN_SOL.id,
    eventLinks: [
      { eventId: "evt_sol_1", relationship: "supports" },
      { eventId: "evt_sol_1", relationship: "context" },
    ],
    db,
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) {
    assert.equal(dup.status, 400);
    assert.equal(dup.code, "duplicate_event_link");
  }

  // Cap at 8 enforced in both CreateTakeSchema and validateTakeEventLinks.
  const nineLinks = Array.from({ length: MAX_TAKE_EVENT_LINKS + 1 }, (_, i) => ({
    eventId: `evt_extra_${i}`,
    relationship: "context" as const,
  }));
  const overCap = await validateTakeEventLinks({
    tokenId: TOKEN_SOL.id,
    eventLinks: nineLinks,
    db,
  });
  assert.equal(overCap.ok, false);
  if (!overCap.ok) {
    assert.equal(overCap.status, 400);
    assert.equal(overCap.code, "too_many_event_links");
  }

  const schemaOverCap = CreateTakeSchema.safeParse({
    tokenId: TOKEN_SOL.id,
    title: "Valid title here",
    body: "A sufficiently long body explaining the Take thesis clearly and concretely.",
    stance: "bullish",
    horizonDays: 14,
    invalidationConditions: ["Breaks range low"],
    eventLinks: nineLinks,
  });
  assert.equal(schemaOverCap.success, false);
});

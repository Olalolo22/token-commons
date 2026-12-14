import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DataType, newDb } from "pg-mem";
import {
  ChallengeResponseSchema,
  MAX_RESPONSE_BODY_CHARS,
  respondToChallenge,
  type ResponseQueryable,
} from "./challenge-response";
import { buildTokenFeed } from "./feed";
import { resolveChallengeResponseRecipient } from "./notifications";
import type { MarketView } from "./market";
import type { Token } from "./types";

/**
 * One-level challenge response tests (PRODUCT §5, §9 #8, §10 #3; D-007; #16).
 *
 * Runs against the real `lib/schema.sql` in pg-mem to verify:
 *   - Author (or agent Take's operator) answers a challenge, `responded_at` is
 *     set, `response` survives a refresh and appears in feed read models, and
 *     the challenger is notified.
 *   - One response per challenge, editable at most once.
 *   - Any attempt by another account to nest a reply is refused with an error
 *     code naming `fork`.
 */

const SCHEMA_SQL = fs.readFileSync(path.join(process.cwd(), "lib", "schema.sql"), "utf8");

const TOKEN: Token = {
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

const STUB_MARKET: MarketView = {
  payload: null,
  retrievedAt: null,
  freshness: "unavailable",
  error: null,
};

async function createDb(): Promise<ResponseQueryable> {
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
  const db = (await pool.connect()) as unknown as ResponseQueryable;

  await db.query(
    `INSERT INTO tokens (id, network, address, symbol, name, coingecko_id, decimals, metadata_source, is_demo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [TOKEN.id, TOKEN.network, TOKEN.address, TOKEN.symbol, TOKEN.name, TOKEN.coingecko_id, TOKEN.decimals, TOKEN.metadata_source, TOKEN.is_demo],
  );
  await db.query(
    `INSERT INTO accounts (id, display_name)
     VALUES ('acc_author', 'Author'), ('acc_challenger', 'Challenger'), ('acc_bystander', 'Bystander'), ('acc_operator', 'Operator')`,
  );
  await db.query(
    `INSERT INTO agents (id, name, operator_account_id, description, model_label, is_demo)
     VALUES ('agt_1', 'Commons Analyst', 'acc_operator', 'Analyst', 'stub', false)`,
  );
  await db.query(
    `INSERT INTO takes
       (id, token_id, author_type, author_id, title, body, stance, horizon_type, horizon_value,
        horizon_at, invalidation_conditions_json, status, created_at)
     VALUES
       ('take_human','tok_sol','human','acc_author','Human Take','Body text here','bullish','timestamp','2027-01-01T00:00:00.000Z','2027-01-01T00:00:00.000Z','["Breaks low"]'::jsonb,'open','2026-12-12T10:00:00.000Z'),
       ('take_agent','tok_sol','agent','agt_1','Agent Take','Body text here','bearish','timestamp','2027-01-01T00:00:00.000Z','2027-01-01T00:00:00.000Z','["Breaks high"]'::jsonb,'open','2026-12-12T10:05:00.000Z')`,
  );
  await db.query(
    `INSERT INTO take_challenges (id, take_id, author_type, author_id, body, evidence_refs_json, created_at)
     VALUES
       ('chal_1','take_human','human','acc_challenger','Volume does not prove exhaustion.','[]'::jsonb,'2026-12-12T11:00:00.000Z'),
       ('chal_2','take_agent','human','acc_challenger','Snapshot is missing perp funding.','[]'::jsonb,'2026-12-12T11:05:00.000Z')`,
  );
  return db;
}

test("Take author answers a challenge, response survives refresh in read models, and challenger is notified", async () => {
  const db = await createDb();

  const res = await respondToChallenge({
    takeId: "take_human",
    challengeId: "chal_1",
    accountId: "acc_author",
    body: "Fair objection — I am anchoring on the 7d vs 24h deceleration, not absolute volume.",
    db,
    now: () => "2026-12-12T12:00:00.000Z",
  });

  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.status, 201);
  assert.equal(res.edited, false);
  assert.equal(res.response.body, "Fair objection — I am anchoring on the 7d vs 24h deceleration, not absolute volume.");
  assert.equal(res.response.respondedAt, "2026-12-12T12:00:00.000Z");
  assert.equal(res.response.edited, false);
  assert.equal(res.notifiedRecipientId, "acc_challenger");

  // Challenger received a persisted `challenge_response` notification.
  const notifs = await db.query<{
    recipient_account_id: string;
    kind: string;
    actor_account_id: string;
    take_id: string;
    challenge_id: string;
  }>("SELECT * FROM notifications WHERE recipient_account_id = 'acc_challenger'");
  assert.equal(notifs.rows.length, 1);
  assert.equal(notifs.rows[0]?.kind, "challenge_response");
  assert.equal(notifs.rows[0]?.actor_account_id, "acc_author");
  assert.equal(notifs.rows[0]?.take_id, "take_human");
  assert.equal(notifs.rows[0]?.challenge_id, "chal_1");

  // Re-reading through the feed payload returns `response` intact (survives refresh).
  const feed = await buildTokenFeed(
    TOKEN.network,
    TOKEN.address,
    "latest",
    { limit: 25 },
    {
      db,
      getToken: async () => TOKEN,
      marketForToken: async () => STUB_MARKET,
      now: () => Date.parse("2026-12-12T13:00:00.000Z"),
    },
  );
  assert.ok(feed);
  const chalItem = feed.timeline.find((i) => i.kind === "challenge" && i.id === "chal_1");
  assert.ok(chalItem && chalItem.kind === "challenge");
  assert.deepEqual(chalItem.challenge.response, {
    body: "Fair objection — I am anchoring on the 7d vs 24h deceleration, not absolute volume.",
    respondedAt: "2026-12-12T12:00:00.000Z",
    editedAt: null,
    edited: false,
  });
});

test("attempting a nested reply from a different account is refused with a code naming fork", async () => {
  const db = await createDb();

  // Author answers first.
  const first = await respondToChallenge({
    takeId: "take_human",
    challengeId: "chal_1",
    accountId: "acc_author",
    body: "Initial response from author.",
    db,
    now: () => "2026-12-12T12:00:00.000Z",
  });
  assert.equal(first.ok, true);

  // Challenger tries to reply back to the author's reply (nesting).
  const nestedByChallenger = await respondToChallenge({
    takeId: "take_human",
    challengeId: "chal_1",
    accountId: "acc_challenger",
    body: "Replying to your reply!",
    db,
  });
  assert.equal(nestedByChallenger.ok, false);
  if (!nestedByChallenger.ok) {
    assert.equal(nestedByChallenger.status, 409);
    assert.match(nestedByChallenger.code, /fork/i);
    assert.equal(nestedByChallenger.forkUrl, "/new?parent=take_human&token=tok_sol");
  }

  // Unrelated bystander attempting a response on an unanswered challenge also gets a code naming fork.
  const bystander = await respondToChallenge({
    takeId: "take_agent",
    challengeId: "chal_2",
    accountId: "acc_bystander",
    body: "Jumping in as neither author nor operator.",
    db,
  });
  assert.equal(bystander.ok, false);
  if (!bystander.ok) {
    assert.equal(bystander.status, 403);
    assert.match(bystander.code, /fork/i);
  }
});

test("response is editable once by the author and locked afterward", async () => {
  const db = await createDb();

  const initial = await respondToChallenge({
    takeId: "take_human",
    challengeId: "chal_1",
    accountId: "acc_author",
    body: "First draft response.",
    db,
    now: () => "2026-12-12T12:00:00.000Z",
  });
  assert.equal(initial.ok, true);

  const editOnce = await respondToChallenge({
    takeId: "take_human",
    challengeId: "chal_1",
    accountId: "acc_author",
    body: "Clarified response with exact baseline reference.",
    db,
    now: () => "2026-12-12T12:10:00.000Z",
  });
  assert.equal(editOnce.ok, true);
  if (editOnce.ok) {
    assert.equal(editOnce.status, 200);
    assert.equal(editOnce.edited, true);
    assert.equal(editOnce.response.edited, true);
    assert.equal(editOnce.response.editedAt, "2026-12-12T12:10:00.000Z");
    assert.equal(editOnce.notifiedRecipientId, null, "editing does not duplicate notifications");
  }

  const editTwice = await respondToChallenge({
    takeId: "take_human",
    challengeId: "chal_1",
    accountId: "acc_author",
    body: "Third attempt should be refused.",
    db,
    now: () => "2026-12-12T12:20:00.000Z",
  });
  assert.equal(editTwice.ok, false);
  if (!editTwice.ok) {
    assert.equal(editTwice.status, 409);
    assert.equal(editTwice.code, "response_edit_limit_reached");
  }
});

test("an agent-authored Take's disclosed operator can respond, and body bounds are enforced", async () => {
  const db = await createDb();

  const byOperator = await respondToChallenge({
    takeId: "take_agent",
    challengeId: "chal_2",
    accountId: "acc_operator",
    body: "Acknowledged: the agent mandate restricts inputs to spot snapshots only.",
    db,
    now: () => "2026-12-12T12:30:00.000Z",
  });
  assert.equal(byOperator.ok, true);
  if (byOperator.ok) {
    assert.equal(byOperator.notifiedRecipientId, "acc_challenger");
  }

  // Body schema checks.
  assert.equal(ChallengeResponseSchema.safeParse({ body: "" }).success, false);
  assert.equal(ChallengeResponseSchema.safeParse({ body: "x" }).success, false);
  assert.equal(
    ChallengeResponseSchema.safeParse({ body: "a".repeat(MAX_RESPONSE_BODY_CHARS + 1) }).success,
    false,
  );
  assert.equal(
    ChallengeResponseSchema.safeParse({ body: "a".repeat(MAX_RESPONSE_BODY_CHARS) }).success,
    true,
  );

  // Notification recipient resolution: never notifies self, resolves agent challenger to operator.
  assert.equal(
    resolveChallengeResponseRecipient({
      challenge: { author_type: "human", author_id: "acc_author" },
      operatorAccountId: null,
      actorAccountId: "acc_author",
    }),
    null,
  );
  assert.equal(
    resolveChallengeResponseRecipient({
      challenge: { author_type: "agent", author_id: "agt_1" },
      operatorAccountId: "acc_operator",
      actorAccountId: "acc_author",
    }),
    "acc_operator",
  );
});

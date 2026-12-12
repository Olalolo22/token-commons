import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { DataType, newDb } from "pg-mem";
import {
  MAX_CHALLENGE_EVIDENCE_REFS,
  validateChallengeInput,
  type StoredSnapshotRef,
} from "./challenge-evidence";
import { buildTokenFeed, type FeedQueryable } from "./feed";
import type { MarketView } from "./market";
import { insertChallengeTx } from "./repo";
import { parseChallengeEvidenceRefs, type Token } from "./types";

/**
 * Challenge evidence reference tests (PRODUCT §5; ARCHITECTURE §4; #17).
 *
 * Proves:
 *   - Up to 6 structured refs round-trip intact through `take_challenges.evidence_refs_json`
 *     and feed read models, including citing a stored CoinGecko snapshot id and an external URL.
 *   - Stricter than Take evidence: `external_source` without a URL is refused; a market
 *     assertion (or price claim in body or ref) with no stored snapshot id or URL is refused
 *     with a specific reason; fabricated snapshot ids are refused; >6 refs is refused.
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

async function createDb(): Promise<{
  client: Pick<PoolClient, "query"> & FeedQueryable;
  lookupSnapshot: (id: string) => Promise<StoredSnapshotRef | undefined>;
}> {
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
  const client = (await pool.connect()) as unknown as Pick<PoolClient, "query"> & FeedQueryable;

  await client.query(
    `INSERT INTO tokens (id, network, address, symbol, name, coingecko_id, decimals, metadata_source, is_demo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [TOKEN.id, TOKEN.network, TOKEN.address, TOKEN.symbol, TOKEN.name, TOKEN.coingecko_id, TOKEN.decimals, TOKEN.metadata_source, TOKEN.is_demo],
  );
  await client.query("INSERT INTO accounts (id, display_name) VALUES ('acc_1', 'Ada'), ('acc_2', 'Bo')");
  await client.query(
    `INSERT INTO market_snapshots (id, token_id, provider, payload_json, observed_at, retrieved_at, source_endpoint)
     VALUES ('snap_cg_01', 'tok_sol', 'CoinGecko', '{"current_price":142.08}'::jsonb,
             '2026-12-12T14:55:00.000Z', '2026-12-12T15:00:00.000Z', '/coins/markets?ids=solana')`,
  );
  await client.query(
    `INSERT INTO takes
       (id, token_id, author_type, author_id, title, body, stance, horizon_type, horizon_value,
        horizon_at, invalidation_conditions_json, status, created_at)
     VALUES ('take_1','tok_sol','human','acc_1','SOL holds range low','Long body text for test','bullish',
             'timestamp','2027-01-01T00:00:00.000Z','2027-01-01T00:00:00.000Z','["Breaks low"]'::jsonb,
             'open','2026-12-12T15:05:00.000Z')`,
  );

  const lookupSnapshot = async (id: string): Promise<StoredSnapshotRef | undefined> => {
    const res = await client.query<StoredSnapshotRef>(
      "SELECT id, token_id, provider, observed_at, retrieved_at FROM market_snapshots WHERE id = $1",
      [id],
    );
    return res.rows[0];
  };

  return { client, lookupSnapshot };
}

test("a challenge citing a stored CoinGecko snapshot id and a URL round-trips intact", async () => {
  const { client, lookupSnapshot } = await createDb();

  const checked = await validateChallengeInput({
    payload: {
      body: "Price sits at $142.08 in the latest CoinGecko snapshot, and validator fees dropped in the Q4 report.",
      evidenceRefs: [
        {
          kind: "market_metric",
          claim: "SOL spot price is $142.08",
          sourceRef: "snap_cg_01",
        },
        {
          kind: "external_source",
          claim: "Validator fee report shows declining priority fees",
          provider: "Solana Compass",
          sourceUrl: "https://example.org/reports/solana-q4-fees",
          observedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
    },
    lookupSnapshot,
  });

  assert.equal(checked.ok, true);
  if (!checked.ok) return;

  assert.equal(checked.evidenceRefs.length, 2);
  // Snapshot ref automatically enriches provider and observedAt when omitted.
  assert.deepEqual(checked.evidenceRefs[0], {
    kind: "market_metric",
    claim: "SOL spot price is $142.08",
    provider: "CoinGecko",
    sourceRef: "snap_cg_01",
    observedAt: "2026-12-12T14:55:00.000Z",
  });
  assert.deepEqual(checked.evidenceRefs[1], {
    kind: "external_source",
    claim: "Validator fee report shows declining priority fees",
    provider: "Solana Compass",
    sourceUrl: "https://example.org/reports/solana-q4-fees",
    observedAt: "2026-12-10T00:00:00.000Z",
  });

  // Persist through real insertChallengeTx and read back via SQL + feed hydration.
  const challengeId = await insertChallengeTx(
    client,
    {
      takeId: "take_1",
      authorType: "human",
      authorId: "acc_2",
      body: checked.body,
      evidenceRefs: checked.evidenceRefs,
    },
    "chal_rt_1",
    "2026-12-12T15:10:00.000Z",
  );

  const rawRow = (
    await client.query("SELECT evidence_refs_json FROM take_challenges WHERE id = $1", [challengeId])
  ).rows[0] as { evidence_refs_json: unknown };
  assert.deepEqual(parseChallengeEvidenceRefs(rawRow.evidence_refs_json), checked.evidenceRefs);

  const feed = await buildTokenFeed(
    TOKEN.network,
    TOKEN.address,
    "latest",
    { limit: 25 },
    {
      db: client,
      getToken: async () => TOKEN,
      marketForToken: async () => STUB_MARKET,
      now: () => Date.parse("2026-12-12T15:30:00.000Z"),
    },
  );
  assert.ok(feed);
  const chalItem = feed.timeline.find((i) => i.kind === "challenge" && i.id === challengeId);
  assert.ok(chalItem && chalItem.kind === "challenge");
  assert.deepEqual(chalItem.challenge.evidenceRefs, checked.evidenceRefs);
});

test("a challenge asserting a price with no source is refused with a specific reason", async () => {
  const { lookupSnapshot } = await createDb();

  // Case 1: market_metric ref with neither snapshot id nor URL.
  const noSourceRef = await validateChallengeInput({
    payload: {
      body: "The thesis relies on an outdated price assumption.",
      evidenceRefs: [
        {
          kind: "market_metric",
          claim: "SOL traded at $118 yesterday",
        },
      ],
    },
    lookupSnapshot,
  });
  assert.equal(noSourceRef.ok, false);
  if (!noSourceRef.ok) {
    assert.equal(noSourceRef.code, "market_assertion_missing_source");
    assert.match(noSourceRef.error, /snapshot id|sourceUrl/i);
  }

  // Case 2: price figure disguised as author_claim with no source.
  const disguisedClaim = await validateChallengeInput({
    payload: {
      body: "Disagree with the entry basis.",
      evidenceRefs: [
        {
          kind: "author_claim",
          claim: "Price already dropped below $120",
        },
      ],
    },
    lookupSnapshot,
  });
  assert.equal(disguisedClaim.ok, false);
  if (!disguisedClaim.ok) {
    assert.equal(disguisedClaim.code, "market_assertion_missing_source");
  }

  // Case 3: challenge body itself asserts a numeric price with empty evidenceRefs.
  const unsourcedBodyPrice = await validateChallengeInput({
    payload: {
      body: "SOL is actually trading at $115 right now, invalidating the thesis.",
      evidenceRefs: [],
    },
    lookupSnapshot,
  });
  assert.equal(unsourcedBodyPrice.ok, false);
  if (!unsourcedBodyPrice.ok) {
    assert.equal(unsourcedBodyPrice.code, "price_assertion_missing_source");
    assert.match(unsourcedBodyPrice.error, /snapshot id|sourceUrl/i);
  }

  // Case 4: fabricated snapshot id is refused rather than accepted blindly.
  const fakeSnapshot = await validateChallengeInput({
    payload: {
      body: "Spot price was lower.",
      evidenceRefs: [
        {
          kind: "market_metric",
          claim: "SOL price is $110",
          sourceRef: "snap_does_not_exist",
        },
      ],
    },
    lookupSnapshot,
  });
  assert.equal(fakeSnapshot.ok, false);
  if (!fakeSnapshot.ok) {
    assert.equal(fakeSnapshot.code, "snapshot_not_found");
    assert.match(fakeSnapshot.error, /snap_does_not_exist/);
  }
});

test("external_source without URL is refused, cap of 6 is enforced, and qualitative objections pass", async () => {
  const { lookupSnapshot } = await createDb();

  // external_source missing URL -> refused.
  const noUrl = await validateChallengeInput({
    payload: {
      body: "Governance proposal contradicts this assumption.",
      evidenceRefs: [
        {
          kind: "external_source",
          claim: "Proposal 42 lowers validator emissions",
          provider: "Forum",
        },
      ],
    },
    lookupSnapshot,
  });
  assert.equal(noUrl.ok, false);
  if (!noUrl.ok) {
    assert.equal(noUrl.code, "external_source_missing_url");
  }

  // Non-http URL -> refused.
  const badUrl = await validateChallengeInput({
    payload: {
      body: "External link check.",
      evidenceRefs: [
        {
          kind: "external_source",
          claim: "External writeup",
          sourceUrl: "javascript:alert(1)",
        },
      ],
    },
    lookupSnapshot,
  });
  assert.equal(badUrl.ok, false);
  if (!badUrl.ok) {
    assert.equal(badUrl.code, "invalid_source_url");
  }

  // More than 6 refs -> refused.
  const sevenRefs = Array.from({ length: MAX_CHALLENGE_EVIDENCE_REFS + 1 }, (_, i) => ({
    kind: "external_source" as const,
    claim: `Source note ${i + 1}`,
    sourceUrl: `https://example.org/source/${i + 1}`,
  }));
  const tooMany = await validateChallengeInput({
    payload: { body: "Many refs.", evidenceRefs: sevenRefs },
    lookupSnapshot,
  });
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) {
    assert.equal(tooMany.code, "too_many_evidence_refs");
  }

  // Qualitative reasoning objection (no numeric price assertion) passes cleanly with empty refs.
  const qualitative = await validateChallengeInput({
    payload: {
      body: "The inference from seller exhaustion is unsupported by the reasoning provided.",
      evidenceRefs: [],
    },
    lookupSnapshot,
  });
  assert.equal(qualitative.ok, true);
});

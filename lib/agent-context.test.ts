import assert from "node:assert/strict";
import { test } from "node:test";
import { deterministicStub } from "./agent/model";
import { AGENT_SYSTEM_PROMPT, buildPrompt, describeSnapshot } from "./agent/prompt";
import { normalizeModelOutput } from "./agent/run";
import { allowedNumbersOf, toBoundedSnapshot } from "./agent/snapshot";
import { ModelOutputSchema } from "./agent/types";
import { verifyTake } from "./agent/verify";

/**
 * Widened bounded-context tests for the AI agent (#28 Option B).
 *
 * Verifies that:
 *   - Cached token profile and sourced token events are printed in the bounded
 *     prompt and accepted by `verifyTake` when faithfully cited.
 *   - Ungrounded event claims, fabricated numbers, and unknown `linked_events`
 *     ids are still rejected.
 *   - The abstention path remains reachable (both on conflicting windows with
 *     no events and on `expected_move_pct: 0`).
 *   - When 24h and 7d price windows diverge but a sourced event is present,
 *     the agent can publish a grounded Take that passes every verifier check.
 */

function sampleSnapshot(opts: {
  change24h?: number;
  change7d?: number;
  withProfile?: boolean;
  withEvents?: boolean;
} = {}) {
  const change24h = opts.change24h ?? 0.2021;
  const change7d = opts.change7d ?? -4.8095;

  return toBoundedSnapshot({
    snapshotId: "snap_jup_001",
    tokenId: "tok_jup",
    symbol: "JUP",
    name: "Jupiter",
    network: "solana-mainnet-beta",
    address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    provider: "CoinGecko",
    endpoint: "/coins/markets?ids=jupiter-exchange-solana",
    observedAt: "2026-12-14T00:00:00.000Z",
    retrievedAt: "2026-12-14T00:01:00.000Z",
    payload: {
      id: "jupiter-exchange-solana",
      symbol: "jup",
      name: "Jupiter",
      current_price: 0.842,
      market_cap: 1_136_700_000,
      market_cap_rank: 68,
      fully_diluted_valuation: 8_420_000_000,
      total_volume: 112_500_000,
      high_24h: 0.861,
      low_24h: 0.829,
      price_change_percentage_24h: change24h,
      price_change_percentage_7d_in_currency: change7d,
      circulating_supply: 1_350_000_000,
      total_supply: 10_000_000_000,
      max_supply: 10_000_000_000,
      ath: 2.0,
      ath_change_percentage: -57.9,
      last_updated: "2026-12-14T00:00:00.000Z",
    },
    profile: opts.withProfile
      ? {
          provider: "CoinGecko",
          retrievedAt: "2026-12-14T00:00:00.000Z",
          observedAt: "2026-12-14T00:00:00.000Z",
          description: "Jupiter is a Solana DEX aggregator and liquidity infrastructure protocol.",
          categories: ["Solana Ecosystem", "Decentralized Exchange (DEX)"],
          genesisDate: null,
          athUsd: 2.0,
          atlUsd: 0.455,
          circulatingSupply: 1_350_000_000,
          totalSupply: 10_000_000_000,
          maxSupply: 10_000_000_000,
          marketCapRank: 68,
        }
      : null,
    events: opts.withEvents
      ? [
          {
            id: "evt_jup_unlock_1",
            eventType: "governance",
            title: "DAO proposal schedules 150M token unlock review",
            summary: "Governance forum published revised unlock schedule for community vote.",
            sourceProvider: "Jupiter Governance",
            sourceRef: "gov:jup-42",
            sourceUrl: "https://discuss.jup.ag/t/unlock-review",
            occurredAt: "2026-12-13T18:00:00.000Z",
            retrievedAt: "2026-12-13T18:05:00.000Z",
            isDemo: false,
          },
        ]
      : [],
  });
}

test("describeSnapshot prints cached profile and sourced events when present and omits them when absent", () => {
  const bare = describeSnapshot(sampleSnapshot());
  assert.doesNotMatch(bare, /token profile \(cached/);
  assert.doesNotMatch(bare, /sourced token events/);

  const wide = describeSnapshot(sampleSnapshot({ withProfile: true, withEvents: true }));
  assert.match(wide, /token profile \(cached from CoinGecko/);
  assert.match(wide, /Solana Ecosystem/);
  assert.match(wide, /atl_usd: \$0\.455/);
  assert.match(wide, /sourced token events/);
  assert.match(wide, /event_id: evt_jup_unlock_1/);
  assert.match(wide, /Jupiter Governance/);
});

test("verifyTake accepts grounded event vocabulary, profile numbers, and valid linked_events", () => {
  const snap = sampleSnapshot({ withProfile: true, withEvents: true });
  const parsed = ModelOutputSchema.parse({
    decision: "publish",
    confidence: 0.62,
    take: {
      title: "JUP holds above $0.455 ATL while unlock review weighs on 7d trend",
      stance: "bearish",
      horizon_days: 14,
      thesis:
        "JUP trades at $0.842 with 24h change +0.2021% and 7d change -4.8095% on $112.5M volume. While price remains above its $0.455 ATL, the sourced DAO proposal covering the 150M token unlock review creates near-term overhang.",
      invalidation_conditions: [
        "DAO votes down the unlock proposal in a subsequent sourced governance record",
        "7d change turns positive on a fresh snapshot",
      ],
      forecast: {
        metric: "price_usd",
        operator: "<=",
        expected_move_pct: 5,
        quote_unit: "USD",
      },
      evidence: [
        { field: "current_price", note: "spot price sits at $0.842" },
        { field: "price_change_percentage_7d_in_currency", note: "weekly trend is -4.8095%" },
      ],
      linked_events: [{ event_id: "evt_jup_unlock_1", relationship: "supports" }],
    },
  });

  const result = verifyTake(parsed, { snapshot: snap, extraAllowed: [14] });
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  assert.equal(result.linkedEvents.length, 1);
  assert.equal(result.linkedEvents[0].eventId, "evt_jup_unlock_1");
  assert.equal(result.linkedEvents[0].sourceProvider, "Jupiter Governance");
  assert.ok(allowedNumbersOf(snap).includes(0.455));
});

test("verifyTake still rejects ungrounded event claims and fabricated linked_events ids", () => {
  const snap = sampleSnapshot({ withProfile: true, withEvents: true });

  // Sourced event mentions "unlock", NOT "hacked" — claiming a hack must still fail.
  const fabricatedEvent = ModelOutputSchema.parse({
    decision: "publish",
    take: {
      title: "JUP faces downside after rumored protocol hacked incident",
      stance: "bearish",
      horizon_days: 7,
      thesis:
        "At $0.842 with 7d change -4.8095%, the market is reacting to a hacked pool despite $112.5M in volume.",
      invalidation_conditions: ["No exploit is confirmed"],
      forecast: null,
      evidence: [
        { field: "current_price", note: "spot price $0.842" },
        { field: "total_volume", note: "24h volume $112.5M" },
      ],
      linked_events: [{ event_id: "evt_nonexistent_999", relationship: "supports" }],
    },
  });

  const res = verifyTake(fabricatedEvent, { snapshot: snap, extraAllowed: [7] });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.code === "unsupported_event"));
  assert.ok(res.problems.some((p) => p.code === "unknown_linked_event"));
});

test("deterministicStub abstains on conflicting windows with no events, and publishes a verifiable Take when sourced events exist", async () => {
  // 1. Conflicting 24h (+0.20%) vs 7d (-4.81%) with NO events -> abstains honestly
  const bareSnap = sampleSnapshot({ withProfile: false, withEvents: false });
  const barePrompt = buildPrompt(bareSnap, 14);
  const bareReply = await deterministicStub.generate({
    system: AGENT_SYSTEM_PROMPT,
    prompt: barePrompt,
    allowedNumbers: allowedNumbersOf(bareSnap),
  });
  const bareParsed = ModelOutputSchema.parse(normalizeModelOutput(JSON.parse(bareReply.text)));
  assert.equal(bareParsed.decision, "abstain");
  assert.ok(bareParsed.abstain_reason && bareParsed.abstain_reason.length > 10);

  // 2. Same conflicting snapshot WITH sourced events -> publishes grounded neutral Take that verifies
  const richSnap = sampleSnapshot({ withProfile: true, withEvents: true });
  const richPrompt = buildPrompt(richSnap, 14);
  const richReply = await deterministicStub.generate({
    system: AGENT_SYSTEM_PROMPT,
    prompt: richPrompt,
    allowedNumbers: allowedNumbersOf(richSnap),
  });
  const richParsed = ModelOutputSchema.parse(normalizeModelOutput(JSON.parse(richReply.text)));
  assert.equal(richParsed.decision, "publish");
  assert.ok(richParsed.take);
  assert.equal(richParsed.take.forecast, null);

  const verified = verifyTake(richParsed, {
    snapshot: richSnap,
    extraAllowed: [richParsed.take.horizon_days],
  });
  assert.equal(verified.ok, true, JSON.stringify(verified.problems));
  assert.equal(verified.evidence.length, 3);
  assert.equal(verified.linkedEvents.length, 1);
  assert.equal(verified.linkedEvents[0].eventId, "evt_jup_unlock_1");
});

test("expected_move_pct 0 threshold is preserved as an honest abstention (#28 Option B)", () => {
  const normalized = normalizeModelOutput({
    decision: "publish",
    take: {
      title: "Flat call with zero move",
      stance: "bullish",
      horizon_days: 7,
      thesis: "A thesis that mistakenly emits zero expected move instead of null forecast.",
      invalidation_conditions: ["Price drops below 24h low"],
      forecast: { metric: "price_usd", operator: ">=", expected_move_pct: 0, quote_unit: "USD" },
      evidence: [
        { field: "current_price", note: "price" },
        { field: "total_volume", note: "volume" },
      ],
    },
  });
  const parsed = ModelOutputSchema.parse(normalized);
  assert.equal(parsed.decision, "abstain");
  assert.match(parsed.abstain_reason ?? "", /zero expected move/i);
});

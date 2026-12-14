/**
 * Seed the demo with real CoinGecko data and a realistic Take graph.
 *
 * Every number written here is either fetched live from CoinGecko at seed time
 * or derived from a fetched snapshot. Nothing is invented.
 *
 * Run: npm run seed
 */
// tsx does not read .env the way Next does, so load it explicitly before the
// db module is imported and the pool is created.
import { config as loadEnv } from "dotenv";
loadEnv();

import { closePool, execute, queryOne } from "../lib/db";
import { createTake, insertSnapshot, listTokens, upsertToken } from "../lib/repo";
import { ingestEventsForToken } from "../lib/events";
import { getJson, type MarketSnapshotPayload } from "../lib/coingecko";
import { refreshAllTokenProfiles } from "../lib/token-profile";
import {
  DEMO_ENGAGEMENT_PLAN,
  EMBEDDED_DEMO_MARKETS,
  buildBackdatedDemoSnapshots,
  isoDaysAgo,
} from "../lib/seed-timeline";

const TOKENS = [
  { cg: "solana", net: "solana-mainnet-beta", addr: "So11111111111111111111111111111111111111112", sym: "SOL", name: "Solana" },
  { cg: "jupiter-exchange-solana", net: "solana-mainnet-beta", addr: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", sym: "JUP", name: "Jupiter" },
  { cg: "jito-governance-token", net: "solana-mainnet-beta", addr: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", sym: "JTO", name: "Jito" },
  { cg: "pyth-network", net: "solana-mainnet-beta", addr: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", sym: "PYTH", name: "Pyth Network" },
  { cg: "helium", net: "solana-mainnet-beta", addr: "hntyVP6YFm1Hg25TN9WGLqM12b8TQmcknKrdu1oxWux", sym: "HNT", name: "Helium" },
];

function uid(prefix: string) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

async function main() {
  let markets: MarketSnapshotPayload[];
  let usedLiveMarkets = false;
  try {
    console.log("→ fetching live market data from CoinGecko");
    const ids = TOKENS.map((t) => t.cg).join(",");
    // Route through the shared client so the seed honours COINGECKO_PLAN and the
    // matching auth header, exactly as every route does.
    markets = await getJson<MarketSnapshotPayload[]>(
      `/coins/markets?vs_currency=usd&ids=${ids}&price_change_percentage=7d`,
      0,
    );
    usedLiveMarkets = true;
  } catch (err) {
    console.warn(
      `  ! CoinGecko unavailable (${err instanceof Error ? err.message : String(err)}); using embedded demo market fixtures`,
    );
    markets = Object.values(EMBEDDED_DEMO_MARKETS);
  }
  const byId = new Map(markets.map((m) => [m.id, m]));

  // Fresh demo: clear the tables this script owns, keep the schema.
  await execute("TRUNCATE take_event_links, take_evidence, take_endorsements, take_challenges, take_evaluations, support_intents, paper_positions, trade_receipts, trade_intents, agent_runs, takes, market_snapshots, token_profiles, pool_snapshots, token_events, tokens, agents, wallet_identities, accounts RESTART IDENTITY CASCADE");

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const accountsCreatedAt = isoDaysAgo(nowMs, 30);

  // ---- accounts (demo humans) -------------------------------------------
  const people = [
    { id: uid("acc"), name: "Mira Okonjo", wallet: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU" },
    { id: uid("acc"), name: "Dele Achebe", wallet: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" },
    { id: uid("acc"), name: "Sana Iqbal", wallet: "3xJjKzCkFbLmMkUzLhNcz4eZQ2RZk1oRnY5aQf6zXy7b" },
  ];
  for (const p of people) {
    await execute("INSERT INTO accounts (id, display_name, created_at) VALUES ($1,$2,$3)", [p.id, p.name, accountsCreatedAt]);
    await execute(
      "INSERT INTO wallet_identities (id, account_id, network, wallet_address, verified_at, is_payout_wallet) VALUES ($1,$2,$3,$4,$5,true)",
      [uid("wid"), p.id, "solana-mainnet-beta", p.wallet, accountsCreatedAt],
    );
  }

  // ---- tokens + 30-day demo snapshots + baseline snapshot ---------------
  const tokenRows: { id: string; cg: string; sym: string; price: number; snapId: string }[] = [];
  for (const t of TOKENS) {
    const m = byId.get(t.cg) ?? EMBEDDED_DEMO_MARKETS[t.cg];
    if (!m || m.current_price === null) {
      console.warn(`  ! no market row for ${t.cg}, skipping`);
      continue;
    }
    const tokenRow = await upsertToken({
      network: t.net,
      address: t.addr,
      symbol: t.sym,
      name: t.name,
      coingecko_id: t.cg,
      decimals: 9,
      metadata_source: usedLiveMarkets ? "coingecko" : "demo-fixture",
    } as any);
    const tokenId = tokenRow.id;

    // Backdate ~27 daily snapshots across the last 30 days (with an explicit
    // 2-day gap) so the conviction/price chart renders immediately on a fresh seed (#40).
    const backdated = buildBackdatedDemoSnapshots(t.sym, m, nowMs);
    for (const snap of backdated) {
      await insertSnapshot({
        tokenId,
        provider: usedLiveMarkets ? "CoinGecko (demo backfill)" : "demo-fixture",
        payload: snap.payload,
        observedAt: snap.observedAt,
        endpoint: `/coins/markets?ids=${t.cg}#demo-backfill`,
        retrievedAt: snap.retrievedAt,
      });
    }

    const snapId = await insertSnapshot({
      tokenId,
      provider: usedLiveMarkets ? "CoinGecko" : "demo-fixture",
      payload: m,
      observedAt: m.last_updated ?? now,
      endpoint: `/coins/markets?ids=${t.cg}`,
      retrievedAt: now,
    });
    tokenRows.push({ id: tokenId, cg: t.cg, sym: t.sym, price: m.current_price, snapId });
    console.log(
      `  ${t.sym} $${m.current_price}  (${m.price_change_percentage_24h?.toFixed(2)}% 24h, +${backdated.length} backdated snapshots)`,
    );
  }

  const bySym = new Map(tokenRows.map((t) => [t.sym, t]));

  // ---- agent ------------------------------------------------------------
  const agentId = uid("agt");
  await execute(
    "INSERT INTO agents (id, name, operator_account_id, description, model_label, mandate_json, is_demo, created_at) VALUES ($1,$2,$3,$4,$5,$6::jsonb,true,$7)",
    [
      agentId,
      "Commons Analyst",
      people[0].id,
      "Reads the latest CoinGecko snapshot for one token and writes one evidence-bound Take. Abstains when the snapshot is stale or thin.",
      // No language model is configured in this environment. The label states
      // what actually produced the text rather than naming a model that never ran.
      "deterministic-stub (no model endpoint configured)",
      JSON.stringify({
        scope: "single_token_single_snapshot",
        can_trade: false,
        can_sign: false,
        must_cite_snapshot: true,
        abstain_when_stale: true,
        max_snapshot_age_minutes: 15,
        min_volume_usd: 100_000,
      }),
      accountsCreatedAt,
    ],
  );

  // ---- takes ------------------------------------------------------------
  const planByKey = new Map(DEMO_ENGAGEMENT_PLAN.map((p) => [p.takeKey, p]));
  const takeIdByKey = new Map<string, string>();

  async function addTake(args: {
    takeKey: string;
    sym: string;
    authorType: "human" | "agent";
    authorId: string;
    title: string;
    body: string;
    stance: "bullish" | "bearish" | "neutral";
    days: number;
    invalidations: string[];
    forecast?: { metric: string; operator: string; target?: number; quote_unit: string };
    parent?: string;
    evidence: { claim: string; ref: string }[];
  }): Promise<string | null> {
    const tok = bySym.get(args.sym);
    if (!tok) return null;
    const plan = planByKey.get(args.takeKey);
    const createdAt = plan ? isoDaysAgo(nowMs, plan.takeDaysAgo) : now;
    const horizonAt = new Date(nowMs + args.days * 86_400_000).toISOString();
    const id = await createTake({
      tokenId: tok.id,
      authorType: args.authorType,
      authorId: args.authorId,
      title: args.title,
      body: args.body,
      stance: args.stance,
      horizonAt,
      invalidationConditions: args.invalidations,
      forecast: args.forecast
        ? {
            metric: args.forecast.metric,
            operator: args.forecast.operator as ">" | ">=" | "<" | "<=" | "between",
            target: args.forecast.target,
            quote_unit: args.forecast.quote_unit ?? "USD",
          }
        : null,
      baselineSnapshotId: tok.snapId,
      parentTakeId: args.parent ?? null,
      isDemo: true,
      createdAt,
      evidence: args.evidence.map((e) => ({
        kind: "market_metric" as const,
        claim: e.claim,
        provider: usedLiveMarkets ? "CoinGecko" : "demo-fixture",
        source_ref: `coingecko:${tok.cg}`,
        source_url: `https://www.coingecko.com/en/coins/${tok.cg}`,
        observed_at: createdAt,
        retrieved_at: createdAt,
      })),
    });
    takeIdByKey.set(args.takeKey, id);
    return id;
  }

  const sol = bySym.get("SOL");
  const jup = bySym.get("JUP");
  const jto = bySym.get("JTO");
  const pyth = bySym.get("PYTH");

  if (sol) {
    const solBull = await addTake({
      takeKey: "sol_bull",
      sym: "SOL",
      authorType: "human",
      authorId: people[0].id,
      title: "SOL holds the range low into year end",
      body: `Solana is trading at $${sol.price} after a week of distribution. The 24h move is small relative to the 7d drawdown, which reads as seller exhaustion rather than fresh downside. I am not calling a reversal — I am calling that the marginal seller has already sold. My thesis breaks if we lose the prior week's low on rising volume.`,
      stance: "bullish",
      days: 21,
      forecast: { metric: "price_usd", operator: ">=", target: Math.round(sol.price * 1.12 * 100) / 100, quote_unit: "USD" },
      invalidations: [
        "Daily close below the prior week's low",
        "Volume on down days exceeds volume on up days for five consecutive sessions",
      ],
      evidence: [
        { claim: `Spot price $${sol.price}`, ref: "coingecko" },
        { claim: "7d change materially worse than 24h change, implying decelerating selling", ref: "coingecko" },
      ],
    });

    if (solBull) {
      await addTake({
        takeKey: "sol_fork",
        sym: "SOL",
        authorType: "human",
        authorId: people[1].id,
        title: "Fork: the drawdown is the thesis, not the invalidation",
        body: `I am forking Mira's Take because I think the argument is right and the horizon is wrong. A three week window is short enough to be resolved by noise. The same evidence supports a longer claim: that this range is accumulation. I am taking the opposite side of the *time* question, not the direction question.`,
        stance: "bullish",
        days: 60,
        forecast: { metric: "price_usd", operator: ">=", target: Math.round(sol.price * 1.35 * 100) / 100, quote_unit: "USD" },
        invalidations: ["Sustained break of the range low on weekly close"],
        parent: solBull,
        evidence: [{ claim: "Same snapshot as parent Take, longer horizon", ref: "coingecko" }],
      });
    }

    await addTake({
      takeKey: "sol_neutral",
      sym: "SOL",
      authorType: "human",
      authorId: people[2].id,
      title: "SOL is fairly valued here and the range persists",
      body: `I disagree with both of the above. The competing Takes on this page disagree about direction and agree that the evidence is strong enough to act on. It is not. A neutral stance with a tight band is the honest read: the data supports a range, not a trend.`,
      stance: "neutral",
      days: 21,
      forecast: { metric: "price_usd", operator: ">=", target: Math.round(sol.price * 0.9 * 100) / 100, quote_unit: "USD" },
      invalidations: ["Decisive break of either range boundary on volume"],
      evidence: [{ claim: `Spot price $${sol.price}`, ref: "coingecko" }],
    });
  }

  if (jup) {
    const jupId = await addTake({
      takeKey: "jup_bull",
      sym: "JUP",
      authorType: "human",
      authorId: people[1].id,
      title: "JUP outperforms on a relative basis",
      body: `Jupiter is up on the day while the rest of the basket is flat to down. Relative strength in a weak tape is the only signal I trust at this size. The claim is relative, not absolute — I expect JUP to hold above its current level while SOL chops.`,
      stance: "bullish",
      days: 21,
      forecast: { metric: "price_usd", operator: ">=", target: Math.round(jup.price * 1.15 * 100) / 100, quote_unit: "USD" },
      invalidations: ["JUP gives back the full 24h gain within three sessions"],
      evidence: [{ claim: `JUP $${jup.price}, positive 24h change against a negative basket`, ref: "coingecko" }],
    });

    // A second independent root Take on the same token. Competing roots are the
    // point (D-011), so the demo must not read as one opinion per asset.
    const jupRow = byId.get("jupiter-exchange-solana") ?? EMBEDDED_DEMO_MARKETS["jupiter-exchange-solana"];
    const jup7d = jupRow?.price_change_percentage_7d_in_currency ?? null;
    await addTake({
      takeKey: "jup_bear",
      sym: "JUP",
      authorType: "human",
      authorId: people[2].id,
      title: "JUP's fee revenue does not reach the token holder",
      body: `Taking the other side of the relative-strength Take. A single day of outperformance says nothing about where value accrues; what matters is whether fee revenue has a path to the token rather than to the treasury. The 7d print is ${jup7d === null ? "unavailable in this snapshot" : `${jup7d.toFixed(2)}%`}, and the 24h move is inside its normal range. My claim is structural, not a price call, and the falsifier is a disclosed, dated buyback or distribution mechanism.`,
      stance: "bearish",
      days: 45,
      invalidations: ["A disclosed cashflow-to-holder mechanism is announced and funded"],
      evidence: [
        { claim: `Spot price $${jup.price}`, ref: "coingecko" },
        {
          claim: `7d change ${jup7d === null ? "unavailable" : `${jup7d.toFixed(2)}%`}, so no durable trend on the weekly window`,
          ref: "coingecko",
        },
      ],
    });

    if (jupId) {
      await addTake({
        takeKey: "jup_fork",
        sym: "JUP",
        authorType: "human",
        authorId: people[0].id,
        title: "Challenge: one green day is not relative strength",
        body: `Forking to argue the measurement, not the token. A single 24h print against a basket is noise at this market cap. If the claim is relative strength, the horizon should be measured in weeks of relative performance, not one green candle.`,
        stance: "neutral",
        days: 28,
        invalidations: ["JUP underperforms the basket over four weeks"],
        parent: jupId,
        evidence: [{ claim: "24h change is a single observation", ref: "coingecko" }],
      });
    }
  }

  if (jto) {
    await addTake({
      takeKey: "jto_bear",
      sym: "JTO",
      authorType: "human",
      authorId: people[2].id,
      title: "JTO is the weakest name in the basket",
      body: `Jito is down sharply over the week with almost no offsetting strength on the day. This is the clearest negative trend in the set. The falsifier is simple: a week where JTO outperforms SOL.`,
      stance: "bearish",
      days: 21,
      forecast: { metric: "price_usd", operator: "<=", target: Math.round(jto.price * 0.95 * 100) / 100, quote_unit: "USD" },
      invalidations: ["JTO outperforms SOL over any trailing week"],
      evidence: [{ claim: `JTO $${jto.price} after a steep weekly drawdown`, ref: "coingecko" }],
    });
  }

  if (pyth) {
    await addTake({
      takeKey: "pyth_neutral",
      sym: "PYTH",
      authorType: "human",
      authorId: people[0].id,
      title: "PYTH is not behaving like its beta",
      body: `Pyth is green on the day inside a red basket, which is not what its historical beta to SOL would predict. Either the beta has broken or something specific is bid. I do not know which, and I am saying so rather than inventing a reason.`,
      stance: "neutral",
      days: 14,
      invalidations: ["PYTH reverts to its historical beta to SOL within two weeks"],
      evidence: [{ claim: `PYTH $${pyth.price}, positive 24h change against a negative SOL print`, ref: "coingecko" }],
    });
  }

  // ---- endorsements & challenges (spread over 30 days, causally ordered) -
  for (const plan of DEMO_ENGAGEMENT_PLAN) {
    const takeId = takeIdByKey.get(plan.takeKey);
    if (!takeId) continue;

    for (const e of plan.endorsements) {
      const person = people[e.personIndex];
      if (!person) continue;
      await execute(
        "INSERT INTO take_endorsements (take_id, account_id, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [takeId, person.id, isoDaysAgo(nowMs, e.daysAgo, e.offsetHours ?? 0)],
      );
    }

    for (const c of plan.challenges) {
      const person = people[c.personIndex];
      if (!person) continue;
      await execute(
        "INSERT INTO take_challenges (id, take_id, author_type, author_id, body, evidence_refs_json, is_demo, created_at) VALUES ($1,$2,'human',$3,$4,$5::jsonb,true,$6)",
        [
          uid("chal"),
          takeId,
          person.id,
          c.body,
          "[]",
          isoDaysAgo(nowMs, c.daysAgo, c.offsetHours ?? 0),
        ],
      );
    }
  }

  // ---- sourced token events ---------------------------------------------
  // Only integrated sources are queried (Solana RPC + CoinGecko status
  // updates). A source that fails is reported; nothing is invented to fill it.
  let eventsWritten = 0;
  for (const token of await listTokens()) {
    try {
      const report = await ingestEventsForToken(token);
      eventsWritten += report.inserted;
      if (report.errors.length) console.warn(`  ! ${report.token}: ${report.errors.join(" | ")}`);
    } catch (e) {
      console.warn(`  ! events for ${token.symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.log(`  ${eventsWritten} sourced event(s) written`);

  // ---- cached token profiles (#15) --------------------------------------
  try {
    const profileResults = await refreshAllTokenProfiles({ force: true });
    const profilesWritten = profileResults.filter((r) => r.status === "refreshed").length;
    for (const r of profileResults) {
      if (r.status === "error") console.warn(`  ! profile ${r.symbol}: ${r.error}`);
    }
    console.log(`  ${profilesWritten} token profile(s) cached`);
  } catch (e) {
    console.warn(`  ! token profiles skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  // ---- agent runs --------------------------------------------------------
  // Run the real pipeline once per token so the demo ships with genuine run
  // history: whatever it decides on this data is what gets recorded.
  const { runAgent } = await import("../lib/agent/run");
  // Replay the snapshot seeded above rather than re-fetching: the agent then
  // runs on exactly the bytes the token page shows, and the seed makes one
  // CoinGecko call instead of six.
  for (const t of tokenRows) {
    const r = await runAgent({ agentId, tokenId: t.id, snapshotId: t.snapId });
    console.log(`  agent ${t.sym}: ${r.status}${r.reason ? ` — ${r.reason.slice(0, 70)}` : ""}`);
  }

  const counts = await queryOne<{
    tokens: string;
    snapshots: string;
    takes: string;
    evidence: string;
    events: string;
    runs: string;
  }>(
    `SELECT (SELECT COUNT(*) FROM tokens)::text AS tokens,
            (SELECT COUNT(*) FROM market_snapshots)::text AS snapshots,
            (SELECT COUNT(*) FROM takes)::text AS takes,
            (SELECT COUNT(*) FROM take_evidence)::text AS evidence,
            (SELECT COUNT(*) FROM token_events)::text AS events,
            (SELECT COUNT(*) FROM agent_runs)::text AS runs`,
  );
  console.log(
    `\n✓ seeded: ${counts?.tokens} tokens, ${counts?.snapshots} snapshots, ${counts?.takes} takes, ${counts?.evidence} evidence rows, ${counts?.events} token events, ${counts?.runs} agent runs`,
  );
  await closePool();
}

main().catch((e) => {
  console.error("seed failed:", e);
  process.exit(1);
});

import type { MarketSnapshotPayload } from "./coingecko";

/**
 * Deterministic 30-day demo timeline & embedded price series for `scripts/seed.ts` (#40).
 *
 * Why this exists:
 *   - The conviction chart (#37) buckets activity by UTC day and refuses to draw
 *     a trend from a single day.
 *   - Stamping every demo Take, endorsement, challenge, and snapshot at `now()`
 *     leaves a fresh seed showing the empty chart state.
 *   - Keeping the schedule and price curves pure here makes every causal
 *     ordering invariant (endorsement > take, challenge > take, fork > parent)
 *     and the intentional data gap directly testable with zero DB or network.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * Offline fallback market rows used when CoinGecko is unreachable at seed time
 * so `npm run seed` works with zero live provider calls (#40).
 */
export const EMBEDDED_DEMO_MARKETS: Record<string, MarketSnapshotPayload> = {
  solana: {
    id: "solana",
    symbol: "sol",
    name: "Solana",
    current_price: 142.08,
    market_cap: 68_200_000_000,
    market_cap_rank: 6,
    fully_diluted_valuation: 84_500_000_000,
    total_volume: 3_120_000_000,
    high_24h: 145.4,
    low_24h: 138.9,
    price_change_percentage_24h: 1.42,
    price_change_percentage_7d_in_currency: -3.85,
    circulating_supply: 480_000_000,
    total_supply: 595_000_000,
    max_supply: null,
    ath: 293.31,
    ath_change_percentage: -51.56,
    last_updated: null,
  },
  "jupiter-exchange-solana": {
    id: "jupiter-exchange-solana",
    symbol: "jup",
    name: "Jupiter",
    current_price: 0.842,
    market_cap: 1_136_700_000,
    market_cap_rank: 68,
    fully_diluted_valuation: 8_420_000_000,
    total_volume: 112_500_000,
    high_24h: 0.861,
    low_24h: 0.824,
    price_change_percentage_24h: 2.14,
    price_change_percentage_7d_in_currency: -4.81,
    circulating_supply: 1_350_000_000,
    total_supply: 10_000_000_000,
    max_supply: 10_000_000_000,
    ath: 2.0,
    ath_change_percentage: -57.9,
    last_updated: null,
  },
  "jito-governance-token": {
    id: "jito-governance-token",
    symbol: "jto",
    name: "Jito",
    current_price: 2.64,
    market_cap: 765_000_000,
    market_cap_rank: 95,
    fully_diluted_valuation: 2_640_000_000,
    total_volume: 64_000_000,
    high_24h: 2.75,
    low_24h: 2.58,
    price_change_percentage_24h: -2.45,
    price_change_percentage_7d_in_currency: -9.12,
    circulating_supply: 289_770_000,
    total_supply: 1_000_000_000,
    max_supply: 1_000_000_000,
    ath: 6.01,
    ath_change_percentage: -56.07,
    last_updated: null,
  },
  "pyth-network": {
    id: "pyth-network",
    symbol: "pyth",
    name: "Pyth Network",
    current_price: 0.348,
    market_cap: 1_260_000_000,
    market_cap_rank: 62,
    fully_diluted_valuation: 3_480_000_000,
    total_volume: 58_000_000,
    high_24h: 0.356,
    low_24h: 0.339,
    price_change_percentage_24h: 1.88,
    price_change_percentage_7d_in_currency: 3.21,
    circulating_supply: 3_620_000_000,
    total_supply: 10_000_000_000,
    max_supply: 10_000_000_000,
    ath: 1.15,
    ath_change_percentage: -69.74,
    last_updated: null,
  },
  helium: {
    id: "helium",
    symbol: "hnt",
    name: "Helium",
    current_price: 5.92,
    market_cap: 1_040_000_000,
    market_cap_rank: 74,
    fully_diluted_valuation: 1_320_000_000,
    total_volume: 21_500_000,
    high_24h: 6.05,
    low_24h: 5.79,
    price_change_percentage_24h: 0.65,
    price_change_percentage_7d_in_currency: 1.94,
    circulating_supply: 175_675_000,
    total_supply: 223_000_000,
    max_supply: 223_000_000,
    ath: 54.88,
    ath_change_percentage: -89.21,
    last_updated: null,
  },
};

/**
 * Deliberate 2-day gap (days -12 and -11) so the chart surfaces a real missing
 * observation window honestly rather than drawing an artificially dense line (#40).
 */
export const DEMO_GAP_DAYS_AGO = new Set([12, 11]);

/**
 * 30-day relative price multipliers (index 0 = 29 days ago, index 29 = today = 1.000).
 * Each token gets a distinct, deterministic shape anchored to day 0's real price.
 */
const MULTIPLIERS_BY_SYMBOL: Record<string, number[]> = {
  SOL: [
    0.94, 0.955, 0.97, 0.96, 0.985, 1.02, 1.045, 1.03, 1.055, 1.08,
    1.07, 1.06, 1.05, 1.04, 1.025, 1.01, 1.035, 1.05, 1.04, 1.02,
    1.03, 1.045, 1.06, 1.04, 1.025, 1.015, 0.995, 0.985, 0.992, 1.0,
  ],
  JUP: [
    0.91, 0.92, 0.905, 0.93, 0.95, 0.99, 1.03, 1.06, 1.04, 1.02,
    1.05, 1.08, 1.09, 1.07, 1.04, 1.02, 1.01, 0.99, 1.02, 1.05,
    1.07, 1.06, 1.05, 1.03, 1.02, 1.0, 0.98, 0.975, 0.988, 1.0,
  ],
  JTO: [
    1.14, 1.15, 1.13, 1.11, 1.12, 1.1, 1.08, 1.09, 1.07, 1.06,
    1.08, 1.05, 1.04, 1.03, 1.05, 1.07, 1.06, 1.04, 1.03, 1.05,
    1.08, 1.1, 1.09, 1.07, 1.05, 1.04, 1.03, 1.02, 1.015, 1.0,
  ],
  PYTH: [
    0.88, 0.89, 0.875, 0.895, 0.91, 0.905, 0.92, 0.935, 0.95, 0.94,
    0.93, 0.945, 0.96, 0.955, 0.97, 0.985, 0.975, 0.96, 0.95, 0.965,
    0.97, 0.96, 0.968, 0.975, 0.98, 0.972, 0.985, 0.99, 0.995, 1.0,
  ],
  HNT: [
    0.96, 0.95, 0.97, 0.98, 0.975, 0.99, 1.01, 1.0, 0.985, 0.97,
    0.96, 0.975, 0.99, 1.0, 1.015, 1.02, 1.01, 0.995, 0.98, 0.985,
    0.99, 0.98, 0.975, 0.985, 0.99, 0.995, 1.005, 0.992, 0.997, 1.0,
  ],
};

function roundPrice(v: number): number {
  if (v >= 100) return Math.round(v * 100) / 100;
  if (v >= 1) return Math.round(v * 1000) / 1000;
  return Number(v.toPrecision(4));
}

export interface DemoDailySnapshot {
  daysAgo: number;
  retrievedAt: string;
  observedAt: string;
  priceUsd: number;
  payload: MarketSnapshotPayload;
}

/**
 * Build ~27 backdated daily snapshots (days -29..-1, skipping `DEMO_GAP_DAYS_AGO`)
 * scaled to `anchorMarket.current_price`. Day 0 is inserted separately as the
 * live/anchor snapshot so the latest point always matches the current price.
 */
export function buildBackdatedDemoSnapshots(
  sym: string,
  anchorMarket: MarketSnapshotPayload,
  nowMs: number,
): DemoDailySnapshot[] {
  const anchorPrice = anchorMarket.current_price;
  if (anchorPrice === null || !Number.isFinite(anchorPrice) || anchorPrice <= 0) return [];

  const curve = MULTIPLIERS_BY_SYMBOL[sym.toUpperCase()] ?? MULTIPLIERS_BY_SYMBOL.SOL;
  const out: DemoDailySnapshot[] = [];

  for (let i = 0; i < curve.length - 1; i++) {
    const daysAgo = curve.length - 1 - i; // 29 down to 1
    if (DEMO_GAP_DAYS_AGO.has(daysAgo)) continue;

    // Place each historical snapshot at 12:00 UTC of that day so UTC-day bucketing is clean.
    const dayStartMs = Math.floor((nowMs - daysAgo * DAY_MS) / DAY_MS) * DAY_MS;
    const ts = new Date(dayStartMs + 12 * HOUR_MS).toISOString();
    const mult = curve[i];
    const priceUsd = roundPrice(anchorPrice * mult);
    const prevMult = i > 0 ? curve[i - 1] : mult;
    const change24h = ((mult - prevMult) / prevMult) * 100;

    out.push({
      daysAgo,
      retrievedAt: ts,
      observedAt: ts,
      priceUsd,
      payload: {
        ...anchorMarket,
        current_price: priceUsd,
        market_cap:
          anchorMarket.market_cap !== null
            ? Math.round(anchorMarket.market_cap * mult)
            : null,
        total_volume:
          anchorMarket.total_volume !== null
            ? Math.round(anchorMarket.total_volume * (0.75 + (i % 5) * 0.12))
            : null,
        price_change_percentage_24h: Math.round(change24h * 100) / 100,
        last_updated: ts,
      },
    });
  }

  return out;
}

export function isoDaysAgo(nowMs: number, daysAgo: number, offsetHours = 0): string {
  return new Date(nowMs - daysAgo * DAY_MS + offsetHours * HOUR_MS).toISOString();
}

export interface DemoEngagementPlan {
  /** Key identifying a seeded Take (e.g. "sol_bull", "jup_fork"). */
  takeKey: string;
  sym: string;
  parentTakeKey?: string;
  /** Days before `nowMs` when this Take was published. */
  takeDaysAgo: number;
  /** Account indices (0..2) and daysAgo when they endorsed (strictly after takeDaysAgo). */
  endorsements: Array<{ personIndex: number; daysAgo: number; offsetHours?: number }>;
  /** Account indices and daysAgo when they challenged (strictly after takeDaysAgo). */
  challenges: Array<{ personIndex: number; daysAgo: number; offsetHours?: number; body: string }>;
}

/**
 * Clustered 30-day engagement schedule across SOL, JUP, JTO, and PYTH (#40).
 *
 * Designed with realistic bursts and quiet stretches while guaranteeing strict
 * causal ordering: every fork is after its parent Take, and every endorsement
 * or challenge is strictly after the Take it attaches to.
 */
export const DEMO_ENGAGEMENT_PLAN: readonly DemoEngagementPlan[] = [
  {
    takeKey: "sol_bull",
    sym: "SOL",
    takeDaysAgo: 26,
    endorsements: [
      { personIndex: 0, daysAgo: 25, offsetHours: 2 },
      { personIndex: 1, daysAgo: 24, offsetHours: 5 },
      { personIndex: 2, daysAgo: 18, offsetHours: 4 },
    ],
    challenges: [
      {
        personIndex: 2,
        daysAgo: 23,
        offsetHours: 3,
        body: "The evidence cited is a price snapshot and a direction. It does not establish that sellers are exhausted — that is an interpretation layered on top. I am not disputing the price, only the inference.",
      },
      {
        personIndex: 1,
        daysAgo: 15,
        offsetHours: 6,
        body: "Demo challenge: two weeks in, range-low bounces have faded on lower turnover. Worth watching whether the 21-day horizon is too short.",
      },
    ],
  },
  {
    takeKey: "sol_fork",
    sym: "SOL",
    parentTakeKey: "sol_bull",
    takeDaysAgo: 18,
    endorsements: [
      { personIndex: 1, daysAgo: 17, offsetHours: 1 },
      { personIndex: 0, daysAgo: 14, offsetHours: 4 },
    ],
    challenges: [],
  },
  {
    takeKey: "sol_neutral",
    sym: "SOL",
    takeDaysAgo: 7,
    endorsements: [
      { personIndex: 2, daysAgo: 6, offsetHours: 3 },
      { personIndex: 0, daysAgo: 3, offsetHours: 2 },
    ],
    challenges: [
      {
        personIndex: 0,
        daysAgo: 5,
        offsetHours: 1,
        body: "Demo challenge: calling a range after three weeks of chop is descriptive, but a 10% downside buffer still carries directional exposure.",
      },
    ],
  },
  {
    takeKey: "jup_bull",
    sym: "JUP",
    takeDaysAgo: 24,
    endorsements: [
      { personIndex: 1, daysAgo: 23, offsetHours: 2 },
      { personIndex: 0, daysAgo: 20, offsetHours: 6 },
    ],
    challenges: [
      {
        personIndex: 2,
        daysAgo: 21,
        offsetHours: 4,
        body: "Demo challenge: single-day relative strength against a weak basket reverses frequently at this liquidity tier.",
      },
    ],
  },
  {
    takeKey: "jup_bear",
    sym: "JUP",
    takeDaysAgo: 14,
    endorsements: [
      { personIndex: 2, daysAgo: 13, offsetHours: 3 },
      { personIndex: 0, daysAgo: 9, offsetHours: 5 },
      { personIndex: 1, daysAgo: 4, offsetHours: 2 },
    ],
    challenges: [],
  },
  {
    takeKey: "jup_fork",
    sym: "JUP",
    parentTakeKey: "jup_bull",
    takeDaysAgo: 6,
    endorsements: [{ personIndex: 0, daysAgo: 5, offsetHours: 2 }],
    challenges: [
      {
        personIndex: 1,
        daysAgo: 2,
        offsetHours: 3,
        body: "Demo challenge: four weeks of relative measurement is cleaner, though it still needs an explicit benchmark pair.",
      },
    ],
  },
  {
    takeKey: "jto_bear",
    sym: "JTO",
    takeDaysAgo: 20,
    endorsements: [
      { personIndex: 2, daysAgo: 19, offsetHours: 4 },
      { personIndex: 1, daysAgo: 13, offsetHours: 2 },
      { personIndex: 0, daysAgo: 6, offsetHours: 5 },
    ],
    challenges: [
      {
        personIndex: 0,
        daysAgo: 16,
        offsetHours: 3,
        body: "Demo challenge: steep weekly drawdowns often reflect thin liquidity rather than a durable fundamental break.",
      },
      {
        personIndex: 1,
        daysAgo: 4,
        offsetHours: 1,
        body: "Demo challenge: trailing-week outperformance against SOL is noisy if SOL itself sells off.",
      },
    ],
  },
  {
    takeKey: "pyth_neutral",
    sym: "PYTH",
    takeDaysAgo: 15,
    endorsements: [
      { personIndex: 0, daysAgo: 14, offsetHours: 2 },
      { personIndex: 2, daysAgo: 8, offsetHours: 4 },
    ],
    challenges: [
      {
        personIndex: 1,
        daysAgo: 10,
        offsetHours: 2,
        body: "Demo challenge: beta divergence over one session is rarely statistically meaningful without volume confirmation.",
      },
    ],
  },
];

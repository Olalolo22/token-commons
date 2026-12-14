import type { MarketSnapshotPayload } from "./coingecko";

/**
 * The metric registry (#34).
 *
 * A Take declares its forecast as a metric name plus a threshold, but the
 * evaluator used to ignore the name and read `current_price` for every claim —
 * so a `market_cap_usd >= 100` Take on a 671M-market-cap token was stored as
 * `not_met` with `observed_value=0.2022`. The row even said `metric=market_cap_usd`.
 *
 * Every entry below maps a declared metric onto a field that `fetchSnapshot`
 * (`/coins/markets`) actually returns — see `MarketSnapshotPayload` in
 * `lib/coingecko.ts`. Nothing is registered that the provider does not send:
 * an invented field would either be permanently unavailable or, worse, resolve
 * to 0 and settle a claim that was never measured.
 *
 * `series` names the `/coins/{id}/market_chart/range` array that carries the
 * metric's history, which is what makes scoring at the horizon possible (#24).
 * Only price, market cap and 24h volume have a published series; the rest are
 * scored from the stored snapshot nearest the horizon.
 */

export type MetricUnit = "USD" | "COUNT" | "PERCENT";

/**
 * Which way a rise in the metric reads for a bullish thesis. This is metadata
 * for stance-versus-predicate coherence (#35); it is never an input to a
 * verdict, and popularity is never a direction.
 */
export type MetricDirection = "higher_is_bullish" | "lower_is_bullish" | "neutral";

export type SeriesKey = "prices" | "market_caps" | "total_volumes";

export interface MetricDefinition {
  id: string;
  label: string;
  field: keyof MarketSnapshotPayload;
  unit: MetricUnit;
  direction: MetricDirection;
  series?: SeriesKey;
  /** Names a Take may use for this metric. The canonical id is always accepted. */
  aliases: string[];
}

const DEFINITIONS: MetricDefinition[] = [
  {
    id: "price_usd",
    label: "Price",
    field: "current_price",
    unit: "USD",
    direction: "higher_is_bullish",
    series: "prices",
    // The composer and the agent both used short names before the registry existed.
    aliases: ["price", "current_price", "usd_price"],
  },
  {
    id: "market_cap_usd",
    label: "Market cap",
    field: "market_cap",
    unit: "USD",
    direction: "higher_is_bullish",
    series: "market_caps",
    aliases: ["market_cap", "marketcap", "marketcap_usd"],
  },
  {
    id: "volume_24h_usd",
    label: "24h volume",
    field: "total_volume",
    unit: "USD",
    direction: "higher_is_bullish",
    series: "total_volumes",
    aliases: ["volume", "volume_24h", "volume_usd", "total_volume", "total_volume_usd"],
  },
  {
    id: "market_cap_rank",
    label: "Market cap rank",
    field: "market_cap_rank",
    unit: "COUNT",
    direction: "lower_is_bullish",
    aliases: ["rank", "marketcap_rank", "cmc_rank"],
  },
  {
    id: "fdv_usd",
    label: "Fully diluted valuation",
    field: "fully_diluted_valuation",
    unit: "USD",
    direction: "higher_is_bullish",
    aliases: ["fdv", "fully_diluted_valuation", "fully_diluted_valuation_usd"],
  },
  {
    id: "circulating_supply",
    label: "Circulating supply",
    field: "circulating_supply",
    unit: "COUNT",
    direction: "neutral",
    aliases: ["circulating", "circulating_supply_tokens"],
  },
  {
    id: "total_supply",
    label: "Total supply",
    field: "total_supply",
    unit: "COUNT",
    direction: "neutral",
    aliases: ["supply"],
  },
  {
    id: "max_supply",
    label: "Max supply",
    field: "max_supply",
    unit: "COUNT",
    direction: "neutral",
    aliases: [],
  },
  {
    id: "high_24h_usd",
    label: "24h high",
    field: "high_24h",
    unit: "USD",
    direction: "higher_is_bullish",
    aliases: ["high_24h", "high_24h_price_usd"],
  },
  {
    id: "low_24h_usd",
    label: "24h low",
    field: "low_24h",
    unit: "USD",
    direction: "lower_is_bullish",
    aliases: ["low_24h", "low_24h_price_usd"],
  },
  {
    id: "price_change_24h_pct",
    label: "24h price change",
    field: "price_change_percentage_24h",
    unit: "PERCENT",
    direction: "higher_is_bullish",
    aliases: ["price_change_24h", "change_24h_pct"],
  },
  {
    id: "price_change_7d_pct",
    label: "7d price change",
    field: "price_change_percentage_7d_in_currency",
    unit: "PERCENT",
    direction: "higher_is_bullish",
    // Requested by `fetchSnapshot` (`price_change_percentage=7d`), so it is a field the call returns.
    aliases: ["price_change_7d", "change_7d_pct"],
  },
];

const BY_ID = new Map<string, MetricDefinition>(DEFINITIONS.map((d) => [d.id, d]));
const BY_ALIAS = new Map<string, MetricDefinition>();
for (const d of DEFINITIONS) {
  for (const a of d.aliases) BY_ALIAS.set(a, d);
}

/** Every canonical id, in registry order. */
export function metricIds(): string[] {
  return DEFINITIONS.map((d) => d.id);
}

export function metricDefinitions(): MetricDefinition[] {
  return [...DEFINITIONS];
}

function normalize(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "_");
}

/**
 * Resolve a declared metric name to its definition, or null when the name is
 * not one we can read. Callers must treat null as "cannot be measured", never
 * as "read price instead" — that fallback is exactly how #34 happened.
 */
export function metricDefinition(id: string): MetricDefinition | null {
  const key = normalize(id);
  return BY_ID.get(key) ?? BY_ALIAS.get(key) ?? null;
}

export type MetricUnavailableCode = "unknown_metric" | "field_missing" | "value_not_numeric";

export type MetricRead =
  | { value: number }
  | { unavailable: string; code: MetricUnavailableCode };

/**
 * Read one metric out of a stored `/coins/markets` payload.
 *
 * A missing or null field is `unavailable`, never 0: 0 is a real market cap for
 * a dead token and a real volume for a token nobody traded, so coercing one
 * would settle a claim with a number the provider never sent.
 */
export function readMetric(payload: unknown, metricId: string): MetricRead {
  const def = metricDefinition(metricId);
  if (!def) {
    return { unavailable: `metric "${metricId}" is not in the registry`, code: "unknown_metric" };
  }
  if (!payload || typeof payload !== "object") {
    return { unavailable: `no payload to read ${def.id} from`, code: "field_missing" };
  }
  const raw = (payload as Record<string, unknown>)[def.field];
  if (raw === null || raw === undefined) {
    return { unavailable: `field "${def.field}" is missing from the payload`, code: "field_missing" };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { unavailable: `field "${def.field}" is not a finite number`, code: "value_not_numeric" };
  }
  return { value: raw };
}

/** The metric id and provider field path, for `methodology_json`. */
export function metricProvenance(def: MetricDefinition): {
  metric: string;
  field_path: string;
  unit: MetricUnit;
  direction: MetricDirection;
} {
  return {
    metric: def.id,
    field_path: `market_snapshot.payload_json.${def.field}`,
    unit: def.unit,
    direction: def.direction,
  };
}

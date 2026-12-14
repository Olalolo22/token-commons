/** Display helpers. Every one of these degrades honestly on bad input. */

export function usd(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `$${(v / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `$${(v / 1_000).toFixed(2)}K`;
  if (abs >= 1) return `$${v.toFixed(2)}`;
  if (abs >= 0.01) return `$${v.toFixed(4)}`;
  if (abs === 0) return "$0.00";
  return `$${v.toPrecision(4)}`;
}

export function pct(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const s = v >= 0 ? "+" : "";
  return `${s}${v.toFixed(2)}%`;
}

export function compact(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  if (Math.abs(n) >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function abbreviateAddr(a: string): string {
  if (!a || a.length < 10) return a || "—";
  return `${a.slice(0, 4)}…${a.slice(-4)}`;
}

export const shortAddr = abbreviateAddr;

export function relativeTime(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "—";
  const diff = nowMs - then;
  const future = diff < 0;
  const abs = Math.abs(diff);
  const mins = Math.round(abs / 60_000);
  const fmt = (n: number, unit: string) => `${n}${unit}`;

  let out: string;
  if (mins < 1) out = "just now";
  else if (mins < 60) out = fmt(mins, "m");
  else if (mins < 60 * 24) out = fmt(Math.round(mins / 60), "h");
  else if (mins < 60 * 24 * 30) out = fmt(Math.round(mins / (60 * 24)), "d");
  else out = fmt(Math.round(mins / (60 * 24 * 30)), "mo");

  if (out === "just now") return out;
  return future ? `in ${out}` : `${out} ago`;
}

export function countdown(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "—";
  const diff = then - Date.now();
  if (diff <= 0) return "elapsed";
  const h = Math.floor(diff / 3_600_000);
  if (h < 1) return `${Math.max(1, Math.floor(diff / 60_000))}m left`;
  if (h < 48) return `${h}h left`;
  return `${Math.floor(h / 24)}d left`;
}

export function isoDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/**
 * A retrieval time as the reader needs it, never as a bare clock reading.
 *
 * A cached market snapshot can be days old. Printing only "03:12:44 UTC" makes
 * yesterday's read look like this morning's, which is the substitution the
 * freshness rules exist to prevent. So the age is always printed, and a date is
 * added whenever the snapshot was not retrieved today (UTC).
 */
export function retrievedLabel(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return "—";
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "—";
  const now = new Date(nowMs);
  const sameDay = then.toISOString().slice(0, 10) === now.toISOString().slice(0, 10);
  const clock = then.toISOString().slice(11, 19);
  const age = relativeTime(iso, nowMs);
  if (sameDay) return `${clock} UTC (${age})`;
  return `${then.toISOString().slice(0, 10)} ${then.toISOString().slice(11, 16)} UTC (${age})`;
}

export type MarketFreshness = "live" | "cached" | "unavailable";

/**
 * The one-line freshness caption used wherever a market figure appears.
 *
 * `cached` always carries its age, so a stored number is never read as current.
 */
export function freshnessCaption(
  freshness: MarketFreshness,
  retrievedAt: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (freshness === "unavailable") return "no market data";
  if (freshness === "live") return "live";
  const age = relativeTime(retrievedAt, nowMs);
  return age === "—" ? "cached" : `cached · ${age}`;
}

/**
 * Percent P&L of a paper position, in the direction the reader committed to.
 *
 * `supports` profits when price rises, `opposes` when it falls. Nothing here
 * touches funds: a paper position is a record, not a trade.
 */
export function paperPnlPct(
  direction: "supports" | "opposes",
  entry: number | null,
  current: number | null,
): number | null {
  if (entry === null || current === null) return null;
  if (!Number.isFinite(entry) || !Number.isFinite(current) || entry <= 0) return null;
  const move = ((current - entry) / entry) * 100;
  return direction === "supports" ? move : -move;
}

export const STANCE_STYLE: Record<string, { label: string; cls: string; dot: string }> = {
  bullish: { label: "Bullish", cls: "text-jade-400 bg-jade-500/10 border-jade-500/30", dot: "bg-jade-400" },
  bearish: { label: "Bearish", cls: "text-rose-400 bg-rose-500/10 border-rose-500/30", dot: "bg-rose-400" },
  neutral: { label: "Neutral", cls: "text-ink-300 bg-ink-700/40 border-ink-600", dot: "bg-ink-300" },
};

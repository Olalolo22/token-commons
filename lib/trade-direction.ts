import type { Stance } from "./types";

/**
 * Single source of truth mapping a Take's stance and the reader's action
 * (endorse or challenge) to a suggested spot trade side (PRODUCT §5, §11;
 * D-006 spot only; D-015 no obligation; #19).
 *
 * | Take stance | you endorse | you challenge |
 * | ----------- | ----------- | ------------- |
 * | bullish     | buy         | sell          |
 * | bearish     | sell        | buy           |
 * | neutral     | null        | null          |
 *
 * Every UI surface must call `direction(stance, action)` rather than deriving
 * trade direction independently. Returning `"buy"` or `"sell"` only prefills
 * the trade panel — endorsing or challenging never obligates a trade, never
 * creates a trade intent, and never records a paper position.
 */

export type TakeInteractionAction = "endorse" | "challenge";
export type TradeSide = "buy" | "sell";

export function direction(
  stance: Stance,
  action: TakeInteractionAction,
): TradeSide | null {
  if (stance === "neutral") return null;
  if (stance === "bullish") {
    return action === "endorse" ? "buy" : "sell";
  }
  // stance === "bearish"
  return action === "endorse" ? "sell" : "buy";
}

export const TRADE_PREFILL_EVENT = "tc:prefill-trade";

export interface TradePrefillDetail {
  takeId: string;
  side: TradeSide | null;
  action: TakeInteractionAction;
}

export function parseTradeSide(raw: string | null | undefined): TradeSide | null {
  if (raw === "buy" || raw === "sell") return raw;
  return null;
}

export function tradePrefillCaption(
  side: TradeSide | null,
  action: TakeInteractionAction,
): string {
  const verb = action === "endorse" ? "endorsement" : "challenge";
  if (side === "buy") {
    return `Prefilled to Buy from your ${verb}. Optional spot swap — nothing exists until you sign.`;
  }
  if (side === "sell") {
    return `Prefilled to Sell from your ${verb} (spot swap out — requires holding the token). Optional — nothing exists until you sign.`;
  }
  return `Opened from your ${verb} on a neutral Take — no side selected. Choose Buy or Sell if you wish to trade.`;
}

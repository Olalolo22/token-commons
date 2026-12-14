/**
 * Everything the browser and the server must agree on about the demo venue.
 *
 * This module is deliberately dependency-free: the swap panel is a client
 * component and must never pull the server-side transaction builder (or a key)
 * into the browser bundle. Addresses only — no secrets live here.
 */

/** Devnet test mint the demo pool trades against WSOL. */
export const TEST_MINT_ADDRESS = "2j76mnkJEBxbYv8T9c76PbsGzf5XuhpRoK1kwwTg9MpY";

/** Raydium CPMM pool the quote and the instruction both target. */
export const DEMO_POOL_ADDRESS = "12aukygfT6qr5KH9MeeVYb4Y9rsmTzAVzUn633BRCfd";

export const POOL_VENUE_LABEL = "Raydium CPMM";

export const TEST_TOKEN_SYMBOL = "TEST";
export const TEST_TOKEN_NAME = "Devnet test token (CPMM demo pool)";

/** Display symbol for the quote asset. WSOL is SOL before and after wrapping. */
export const QUOTE_SYMBOL = "SOL";

export const SWAP_SLIPPAGE_PRESETS_BPS = [50, 100, 200] as const;

export function explorerTxUrl(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

export function abbreviateAddress(address: string): string {
  if (!address) return "—";
  if (address.length <= 12) return address;
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/**
 * The devnet demo token page is reachable only for the mint the pool holds.
 *
 * A mainnet SOL page shares its address text with the devnet WSOL mint, so the
 * network is part of the check: a mainnet token can never be presented as
 * tradable on the devnet pool.
 */
export function isDevnetDemoToken(network: string, address: string): boolean {
  return network === "solana-devnet" && address === TEST_MINT_ADDRESS;
}

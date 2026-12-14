import { NextRequest, NextResponse } from "next/server";
import { latestSnapshotForToken, parseJsonColumn } from "@/lib/repo";
import { resolveTokenForPage } from "@/lib/search";
import { marketForToken } from "@/lib/market";
import { poolsForToken } from "@/lib/pools";
import { getCachedTokenProfile } from "@/lib/token-profile";
import type { MarketSnapshotPayload } from "@/lib/coingecko";

export const dynamic = "force-dynamic";

/**
 * GET /api/tokens/{network}/{address}
 *
 * Token metadata plus the latest provider-stamped market snapshot, cached
 * token profile, and cached Solana onchain pool liquidity context (#25).
 *
 * `freshness` says whether that snapshot was fetched for this request
 * ("live"), served from a recent stored copy ("cached"), or could not be
 * retrieved at all ("unavailable"). A caller must not render a cached or
 * unavailable value as current. Profile metadata is read strictly from cache
 * (`token_profiles`) and never triggers an outbound CoinGecko call per view.
 */
export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ network: string; address: string }> },
) {
  const { network, address } = await ctx.params;
  const token = await resolveTokenForPage(
    decodeURIComponent(network),
    decodeURIComponent(address),
  );
  if (!token) {
    return NextResponse.json({ error: "unknown token" }, { status: 404 });
  }

  const [market, stored, profile, liquidity] = await Promise.all([
    marketForToken(token.id),
    latestSnapshotForToken(token.id),
    getCachedTokenProfile(token),
    poolsForToken(token.id),
  ]);

  const storedPayload = stored
    ? parseJsonColumn<MarketSnapshotPayload>(stored.payload_json)
    : null;

  return NextResponse.json(
    {
      token: {
        id: token.id,
        network: token.network,
        address: token.address,
        symbol: token.symbol,
        name: token.name,
        coingeckoId: token.coingecko_id,
        decimals: token.decimals,
        metadataSource: token.metadata_source,
        isDemo: token.is_demo,
      },
      profile,
      liquidity,
      market: {
        provider: "CoinGecko",
        freshness: market.freshness,
        retrievedAt: market.retrievedAt,
        error: market.error,
        payload: market.payload,
      },
      latestSnapshot: stored
        ? {
            id: stored.id,
            provider: stored.provider,
            sourceEndpoint: stored.source_endpoint,
            retrievedAt: stored.retrieved_at,
            observedAt: stored.observed_at,
            priceUsd: storedPayload?.current_price ?? null,
            change24hPct: storedPayload?.price_change_percentage_24h ?? null,
            volume24hUsd: storedPayload?.total_volume ?? null,
            marketCapUsd: storedPayload?.market_cap ?? null,
          }
        : null,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

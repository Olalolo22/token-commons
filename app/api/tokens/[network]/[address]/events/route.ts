import { NextRequest, NextResponse } from "next/server";
import { listEventsForToken } from "@/lib/repo";
import { resolveTokenForPage } from "@/lib/search";

export const dynamic = "force-dynamic";

const DEFAULT_EVENTS_LIMIT = 50;
const MAX_EVENTS_LIMIT = 100;

/**
 * GET /api/tokens/{network}/{address}/events?limit=50
 *
 * Returns linkable sourced token events for a token so a Take composer can
 * pick events to cite via `eventLinks` on `POST /api/takes` (#18).
 */
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ network: string; address: string }> },
) {
  const { network, address } = await ctx.params;

  const rawLimit = req.nextUrl.searchParams.get("limit");
  let limit = DEFAULT_EVENTS_LIMIT;
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^\d+$/.test(rawLimit)) {
      return NextResponse.json(
        { error: `limit must be an integer between 1 and ${MAX_EVENTS_LIMIT}` },
        { status: 400 },
      );
    }
    const parsed = Number(rawLimit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_EVENTS_LIMIT) {
      return NextResponse.json(
        { error: `limit must be an integer between 1 and ${MAX_EVENTS_LIMIT}` },
        { status: 400 },
      );
    }
    limit = parsed;
  }

  const token = await resolveTokenForPage(
    decodeURIComponent(network),
    decodeURIComponent(address),
  );
  if (!token) {
    return NextResponse.json({ error: "unknown token" }, { status: 404 });
  }

  const events = await listEventsForToken(token.id, limit);

  return NextResponse.json(
    {
      token: {
        id: token.id,
        network: token.network,
        address: token.address,
        symbol: token.symbol,
        name: token.name,
      },
      events,
      count: events.length,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

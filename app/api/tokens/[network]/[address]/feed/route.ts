import { NextRequest, NextResponse } from "next/server";
import { buildTokenFeed, parseFeedQueryParams } from "@/lib/feed";
import { resolveTokenForPage } from "@/lib/search";

export const dynamic = "force-dynamic";

/**
 * GET /api/tokens/{network}/{address}/feed?sort=latest|active&limit=25&cursor=...
 *
 * One cursor-paginated payload: provider-stamped market updates, sourced token
 * events, root Takes, forks (with `parent_take_id`), and attributed challenges
 * (with `take_id` and author). Challenge, fork, and endorsement counts travel
 * as display metadata only; ordering never reads endorsements or support
 * amounts (D-011, D-017).
 */
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ network: string; address: string }> },
) {
  const { network, address } = await ctx.params;
  const parsed = parseFeedQueryParams(req.nextUrl.searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  const token = await resolveTokenForPage(
    decodeURIComponent(network),
    decodeURIComponent(address),
  );
  if (!token) return NextResponse.json({ error: "unknown token" }, { status: 404 });

  const feed = await buildTokenFeed(token.network, token.address, parsed.sort, {
    limit: parsed.limit,
    cursor: parsed.cursor,
    rawCursor: parsed.rawCursor,
  });
  if (!feed) return NextResponse.json({ error: "unknown token" }, { status: 404 });

  return NextResponse.json(feed, { headers: { "cache-control": "no-store" } });
}

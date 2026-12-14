import { NextRequest, NextResponse } from "next/server";
import { currentAccountId } from "@/lib/session";
import { createTake, getTake, getToken, getTokenById, insertSnapshot, listRevisions, listRootTakesForToken, recentTakes } from "@/lib/repo";
import { compileForecast, resolveTakePredicateRead } from "@/lib/compile-forecast";
import { listLinkedEventsForTakes, validateTakeEventLinks } from "@/lib/event-links";
import { marketForToken } from "@/lib/market";
import { metricIds } from "@/lib/metrics";
import { notifyForkCreated } from "@/lib/notifications";
import { RATE_LIMITS, rateLimiter } from "@/lib/ratelimit";
import { checkRevisionTarget } from "@/lib/revisions";
import { CreateTakeSchema } from "@/lib/take-input";
import type { ForecastSpec, TakeWithMeta } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const tokenId = req.nextUrl.searchParams.get("tokenId");
  const takes = tokenId ? await listRootTakesForToken(tokenId) : await recentTakes(30);
  const linkedByTake = await listLinkedEventsForTakes(takes.map((t) => t.id));
  return NextResponse.json({
    takes: takes.map((t) => ({
      ...t,
      linkedEvents: linkedByTake.get(t.id) ?? [],
      ...resolveTakePredicateRead(t),
    })),
  });
}

export async function POST(req: NextRequest) {
  const accountId = await currentAccountId();
  if (!accountId) {
    return NextResponse.json({ error: "sign in with a Solana wallet first" }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const parsed = CreateTakeSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid take", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) },
      { status: 400 },
    );
  }
  const input = parsed.data;

  // Compile on write (#33): refuse any forecast that nothing can settle with
  // HTTP 422 before touching rate limits or snapshots. Prose-only Takes
  // (`forecast: null`) still create and remain `not_evaluable`.
  const forecast: ForecastSpec | null = input.forecast
    ? {
        metric: input.forecast.metric,
        operator: input.forecast.operator,
        target: input.forecast.target,
        target_low: input.forecast.target_low,
        target_high: input.forecast.target_high,
        quote_unit: input.forecast.quote_unit,
      }
    : null;

  let forecastCompiled = null;
  if (forecast) {
    const compiled = compileForecast(forecast, input.horizonDays);
    if (!compiled.ok) {
      return NextResponse.json(
        {
          error: compiled.reason,
          code: compiled.code,
          detail: compiled.detail,
          validMetrics: metricIds(),
        },
        { status: 422 },
      );
    }
    forecastCompiled = compiled.predicate;
  }

  // Take creation writes to the feed and DB, so cap each account before any
  // token lookup or snapshot insert. See RATE_LIMITS in lib/ratelimit.ts.
  const decision = rateLimiter.consume([
    { key: `take:account:${accountId}`, limit: RATE_LIMITS.takePerAccount },
  ]);
  if (!decision.allowed) {
    return NextResponse.json(
      {
        error: `rate limited: ${RATE_LIMITS.takePerAccount} Takes per hour per account`,
        retryAfterSeconds: decision.retryAfterSeconds,
      },
      { status: 429, headers: { "Retry-After": String(decision.retryAfterSeconds) } },
    );
  }

  // input.tokenId may be a row id or a mint address; resolve both without
  // assuming the network, because devnet tokens are registered too.
  const tokenRow =
    (await getTokenById(input.tokenId)) ??
    (await getToken("solana-mainnet-beta", input.tokenId)) ??
    (await getToken("solana-devnet", input.tokenId));
  if (!tokenRow) return NextResponse.json({ error: "unknown token" }, { status: 404 });

  // A fork points at a real parent on the same token; a dangling or cross-token
  // parent would either violate the foreign key or misdescribe the lineage.
  let parentTake: TakeWithMeta | null = null;
  if (input.parentTakeId) {
    const parent = await getTake(input.parentTakeId);
    if (!parent) return NextResponse.json({ error: "parent take not found" }, { status: 404 });
    if (parent.token_id !== tokenRow.id) {
      return NextResponse.json({ error: "a fork must be on the same token as its parent" }, { status: 400 });
    }
    parentTake = parent;
  }

  // A revision is a new Take linked to the version it restates (PRODUCT §4).
  // Only the original author can speak as themselves; everyone else gets 403.
  if (input.versionOfTakeId) {
    const original = await getTake(input.versionOfTakeId);
    const existingRevisions = original ? await listRevisions(original.id) : [];
    const check = checkRevisionTarget({
      original,
      accountId,
      tokenId: tokenRow.id,
      parentTakeId: input.parentTakeId,
      existingRevisionId: existingRevisions[0]?.id ?? null,
    });
    if (!check.ok) return NextResponse.json({ error: check.error }, { status: check.status });
  }

  // Every linked event must exist and belong to this same token (D-012; #18).
  const eventLinksCheck = await validateTakeEventLinks({
    tokenId: tokenRow.id,
    eventLinks: input.eventLinks,
  });
  if (!eventLinksCheck.ok) {
    return NextResponse.json(
      { error: eventLinksCheck.error, code: eventLinksCheck.code },
      { status: eventLinksCheck.status },
    );
  }

  // Evidence must be anchored to a real, stored snapshot taken at publication.
  const market = await marketForToken(tokenRow.id);
  const snapshotId = market.payload
    ? await insertSnapshot({
        tokenId: tokenRow.id,
        provider: "CoinGecko",
        payload: market.payload,
        observedAt: market.payload.last_updated,
        endpoint: `/coins/markets?ids=${tokenRow.coingecko_id}`,
      })
    : null;

  if (!snapshotId) {
    return NextResponse.json(
      { error: "market data unavailable — a Take needs a baseline snapshot to be evaluable" },
      { status: 503 },
    );
  }

  const horizonAt = new Date(Date.now() + input.horizonDays * 86_400_000).toISOString();

  const evidence = input.evidence.map((e) => ({
    kind: e.kind,
    claim: e.claim,
    provider: "CoinGecko",
    source_ref: `coingecko:${tokenRow.coingecko_id}`,
    source_url: `https://www.coingecko.com/en/coins/${tokenRow.coingecko_id}`,
    observed_at: market.payload?.last_updated ?? null,
    retrieved_at: new Date().toISOString(),
  }));

  const takeId = await createTake({
    tokenId: tokenRow.id,
    authorType: "human",
    authorId: accountId,
    title: input.title,
    body: input.body,
    stance: input.stance,
    horizonAt,
    invalidationConditions: input.invalidationConditions,
    forecast,
    forecastCompiled,
    baselineSnapshotId: snapshotId,
    parentTakeId: input.parentTakeId ?? null,
    versionOfTakeId: input.versionOfTakeId ?? null,
    evidence,
    eventLinks: eventLinksCheck.links,
  });

  // The parent Take is the recipient's. Telling its author the fork exists is
  // best effort: the fork is committed whether or not the write lands.
  if (parentTake) {
    await notifyForkCreated({
      parentTake: {
        id: parentTake.id,
        author_type: parentTake.author_type,
        author_id: parentTake.author_id,
      },
      forkTakeId: takeId,
      actorAccountId: accountId,
    });
  }

  return NextResponse.json({ ok: true, takeId, compiledForecast: forecastCompiled }, { status: 201 });
}


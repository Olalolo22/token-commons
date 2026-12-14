import { notFound } from "next/navigation";
import Link from "next/link";
import { buildTokenFeed, type FeedSort } from "@/lib/feed";
import {
  listEndorsedTakeIdsForToken,
  listEventsForToken,
  listOperatedAgentIds,
  listRootTakesForToken,
} from "@/lib/repo";
import { resolveTokenForPage } from "@/lib/search";
import { priceSeriesForToken } from "@/lib/market";
import { poolsForToken } from "@/lib/pools";
import { getCachedTokenProfile } from "@/lib/token-profile";
import { currentAccountId } from "@/lib/session";
import { abbreviateAddr, compact, pct, usd } from "@/lib/format";
import { Badge, FreshnessNote } from "@/components/ui";
import { Sparkline } from "@/components/sparkline";
import { TokenAboutPanel } from "@/components/token-about-panel";
import { TokenLiquidityPanel } from "@/components/token-liquidity-panel";
import { TokenFeedSurface } from "@/components/token-feed-surface";

export const dynamic = "force-dynamic";

export default async function TokenPage({
  params,
  searchParams,
}: {
  params: Promise<{ network: string; address: string }>;
  searchParams?: Promise<{ sort?: string }>;
}) {
  const [{ network, address }, query] = await Promise.all([
    params,
    searchParams ?? Promise.resolve({} as { sort?: string }),
  ]);

  const token = await resolveTokenForPage(
    decodeURIComponent(network),
    decodeURIComponent(address),
  );
  if (!token) notFound();

  const initialSort: FeedSort = query.sort === "active" ? "active" : "latest";

  const [feed, series, profile, pools, events, roots, accountId] = await Promise.all([
    buildTokenFeed(token.network, token.address, initialSort, { limit: 25 }),
    priceSeriesForToken(token.id, 7),
    getCachedTokenProfile(token),
    poolsForToken(token.id),
    listEventsForToken(token.id, 50),
    listRootTakesForToken(token.id),
    currentAccountId(),
  ]);
  if (!feed) notFound();

  const [endorsedTakeIds, operatedAgentIds] = accountId
    ? await Promise.all([
        listEndorsedTakeIdsForToken(accountId, token.id),
        listOperatedAgentIds(accountId),
      ])
    : [[], []];

  const m = feed.market;
  const breadth = {
    bullish: roots.filter((t) => t.stance === "bullish").length,
    bearish: roots.filter((t) => t.stance === "bearish").length,
    neutral: roots.filter((t) => t.stance === "neutral").length,
  };

  return (
    <div className="flex flex-col gap-6">
      {/* HEADER: identity + market observation + 7d sparkline + freshness */}
      <header className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <Link href="/" className="text-[12px] text-ink-500 hover:text-ink-300">
            ← all tokens
          </Link>
          <div className="mt-1.5 flex flex-wrap items-baseline gap-3">
            <h1 className="text-[26px] font-semibold tracking-tight text-ink-50">
              {token.symbol}
            </h1>
            <span className="tnum text-[13px] text-ink-400" title={token.address}>
              {abbreviateAddr(token.address)}
            </span>
            <span className="text-[14px] text-ink-400">{token.name}</span>
            <Badge>{token.network}</Badge>
          </div>
          <p className="tnum text-[11px] text-ink-500">{token.address}</p>
        </div>

        <section className="card flex flex-col gap-4 p-5">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex flex-col gap-1">
              <span className="tnum text-[34px] font-semibold leading-none tracking-tight text-ink-50">
                {m.priceUsd == null ? (
                  <span className="text-[18px] text-ink-500">unavailable</span>
                ) : (
                  usd(m.priceUsd)
                )}
              </span>
              <span
                className={`tnum text-[13px] font-medium ${
                  m.change24hPct == null
                    ? "text-ink-500"
                    : m.change24hPct >= 0
                      ? "text-jade-400"
                      : "text-rose-400"
                }`}
              >
                {m.change24hPct == null ? "—" : `${pct(m.change24hPct)} · 24h`}
                {m.change7dPct != null ? `  ·  ${pct(m.change7dPct)} · 7d` : ""}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-x-8 gap-y-3 sm:grid-cols-5">
              <Fig label="Market cap" value={compact(m.marketCapUsd)} />
              <Fig label="Volume 24h" value={compact(m.volume24hUsd)} />
              <Fig
                label="Deepest pool"
                value={
                  pools.deepestPool?.reserveInUsd != null
                    ? usd(pools.deepestPool.reserveInUsd)
                    : "unavailable"
                }
              />
              <div className="flex flex-col gap-0.5">
                <span className="text-[10.5px] uppercase tracking-wider text-ink-400">
                  Root Takes ({roots.length})
                </span>
                <span className="tnum flex flex-wrap items-center gap-1.5 text-[12px] font-medium">
                  <span className="text-jade-400">{breadth.bullish} bull</span>
                  <span className="text-rose-400">{breadth.bearish} bear</span>
                  <span className="text-ink-300">{breadth.neutral} neutral</span>
                </span>
              </div>
              <Fig
                label="Discussion"
                value={`${feed.counts.challenges} challenges · ${feed.counts.forks} forks`}
              />
            </div>
          </div>

          <Sparkline points={series.series} />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <FreshnessNote
              freshness={m.freshness}
              retrievedAt={m.retrievedAt}
              error={m.error}
            />
            {series.error ? (
              <span className="text-[11px] text-amber-400">
                chart unavailable — {series.error.slice(0, 60)}
              </span>
            ) : null}
          </div>
        </section>
      </header>

      {/* BODY: unified living surface (About + Liquidity + inline Composer + 5-kind Timeline | Discussion rail + Spot Trade) */}
      <TokenFeedSurface
        initialFeed={feed}
        initialEvents={events}
        initialEndorsedTakeIds={endorsedTakeIds}
        viewerAccountId={accountId}
        operatedAgentIds={operatedAgentIds}
        aboutSlot={
          <div className="flex flex-col gap-6">
            <TokenAboutPanel profile={profile} symbol={token.symbol} />
            <TokenLiquidityPanel pools={pools} symbol={token.symbol} />
          </div>
        }
      />
    </div>
  );
}

function Fig({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[10.5px] uppercase tracking-wider text-ink-400">{label}</span>
      <span className="tnum text-[13px] font-medium text-ink-100">{value}</span>
    </div>
  );
}

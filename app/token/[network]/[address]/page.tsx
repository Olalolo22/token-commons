import { notFound } from "next/navigation";
import Link from "next/link";
import { listEventsForToken, listRootTakesForToken, listTakesForToken } from "@/lib/repo";
import { resolveTokenForPage } from "@/lib/search";
import { marketForToken, priceSeriesForToken } from "@/lib/market";
import { getCachedTokenProfile } from "@/lib/token-profile";
import { usd, pct, compact, relativeTime } from "@/lib/format";
import { StancePill, Badge, FreshnessNote } from "@/components/ui";
import { Sparkline } from "@/components/sparkline";
import { TakeRow } from "@/components/take-row";
import { EventFeed } from "@/components/event-feed";
import { TokenAboutPanel } from "@/components/token-about-panel";
import { SwapPanel } from "@/components/swap-panel";
import { isDevnetDemoToken, TEST_MINT_ADDRESS } from "@/lib/swap-config";

export const dynamic = "force-dynamic";

export default async function TokenPage({
  params,
}: {
  params: Promise<{ network: string; address: string }>;
}) {
  const { network, address } = await params;
  const token = await resolveTokenForPage(
    decodeURIComponent(network),
    decodeURIComponent(address),
  );
  if (!token) notFound();

  const [market, series] = await Promise.all([
    marketForToken(token.id),
    priceSeriesForToken(token.id, 7),
  ]);

  const [roots, all, events, profile] = await Promise.all([
    listRootTakesForToken(token.id),
    listTakesForToken(token.id),
    listEventsForToken(token.id, 25),
    getCachedTokenProfile(token),
  ]);
  const p = market.payload;

  const breadth = {
    bullish: roots.filter((t) => t.stance === "bullish").length,
    bearish: roots.filter((t) => t.stance === "bearish").length,
    neutral: roots.filter((t) => t.stance === "neutral").length,
  };

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-1">
        <Link href="/" className="text-[12px] text-ink-500 hover:text-ink-300">
          ← all tokens
        </Link>
        <div className="mt-2 flex flex-wrap items-baseline gap-3">
          <h1 className="text-[26px] font-semibold tracking-tight text-ink-50">{token.symbol}</h1>
          <span className="text-[14px] text-ink-400">{token.name}</span>
          <Badge>{token.network}</Badge>
        </div>
        <p className="tnum text-[11px] text-ink-500">
          {token.address}
        </p>
      </div>

      <section className="card flex flex-col gap-4 p-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex flex-col gap-1">
            <span className="tnum text-[34px] font-semibold leading-none tracking-tight text-ink-50">
              {p?.current_price == null ? <span className="text-[18px] text-ink-500">unavailable</span> : usd(p.current_price)}
            </span>
            <span
              className={`tnum text-[13px] font-medium ${
                p?.price_change_percentage_24h == null
                  ? "text-ink-500"
                  : p.price_change_percentage_24h >= 0
                    ? "text-jade-400"
                    : "text-rose-400"
              }`}
            >
              {p?.price_change_percentage_24h == null ? "—" : `${pct(p.price_change_percentage_24h)} · 24h`}
              {p?.price_change_percentage_7d_in_currency != null
                ? `  ·  ${pct(p.price_change_percentage_7d_in_currency)} · 7d`
                : ""}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-x-8 gap-y-3 sm:grid-cols-4">
            <Fig label="Market cap" value={compact(p?.market_cap)} />
            <Fig label="Volume 24h" value={compact(p?.total_volume)} />
            <Fig label="24h high" value={p?.high_24h == null ? "—" : usd(p.high_24h)} />
            <Fig label="24h low" value={p?.low_24h == null ? "—" : usd(p.low_24h)} />
          </div>
        </div>

        <Sparkline points={series.series} />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <FreshnessNote freshness={market.freshness} retrievedAt={market.retrievedAt} error={market.error} />
          {series.error ? (
            <span className="text-[11px] text-amber-400">chart unavailable — {series.error.slice(0, 60)}</span>
          ) : null}
        </div>
      </section>

      <TokenAboutPanel profile={profile} symbol={token.symbol} />

      <section id="swap" className="card flex flex-col gap-4 p-5">
        {isDevnetDemoToken(token.network, token.address) ? (
          <SwapPanel />
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[13px] font-semibold text-ink-100">Spot swap</h2>
              <Badge tone="amber">devnet demo only</Badge>
            </div>
            <p className="text-[12px] leading-relaxed text-ink-400">
              Trades in this build run on Solana devnet against one live CPMM pool that holds{" "}
              <span className="text-ink-200">SOL ↔ TEST</span>. {token.symbol} is not in that pool, so no
              swap can be offered here — and this page will not pretend otherwise.
            </p>
            <Link
              href={`/token/solana-devnet/${TEST_MINT_ADDRESS}`}
              className="w-fit text-[12px] text-violet-400 hover:text-violet-300"
            >
              Open the devnet TEST token page to trade →
            </Link>
          </div>
        )}
      </section>

      <EventFeed events={events} symbol={token.symbol} />

      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h2 className="text-[15px] font-semibold text-ink-100">
              Takes <span className="text-ink-500">({roots.length})</span>
            </h2>
            <span className="flex items-center gap-2 text-[11px] text-ink-500">
              <span className="text-jade-400">{breadth.bullish} bull</span>
              <span className="text-rose-400">{breadth.bearish} bear</span>
              <span className="text-ink-300">{breadth.neutral} neutral</span>
            </span>
          </div>
          <Link
            href={`/new?token=${token.id}`}
            className="rounded-md border border-violet-500/40 bg-violet-500/10 px-3 py-1.5 text-[12px] font-medium text-violet-300 transition hover:bg-violet-500/20"
          >
            Write a Take
          </Link>
        </div>

        <p className="text-[12px] text-ink-500">
          A token has no single canonical Take. Root Takes compete; a fork is a new Take with its own
          author, baseline, and evaluation.
        </p>

        {roots.length === 0 ? (
          <div className="card px-6 py-12 text-center text-[13px] text-ink-400">
            No Takes on {token.symbol} yet. Be the first to put a claim on record.
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-ink-800/70 overflow-hidden rounded-xl border border-ink-700/80 bg-ink-900">
            {all.map((t) => (
              <TakeRow key={t.id} take={t} />
            ))}
          </div>
        )}
      </section>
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

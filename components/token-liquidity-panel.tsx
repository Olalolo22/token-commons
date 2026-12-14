import { abbreviateAddr, retrievedLabel, usd } from "@/lib/format";
import type { PoolContextView } from "@/lib/pools";
import { Badge } from "@/components/ui";

/**
 * Solana onchain pool & liquidity context panel (PRODUCT §9 #3, §11; ARCH §6; #25).
 *
 * Shows the deepest pool's reserve and 24h volume plus the top pools with
 * explicit provider (`CoinGecko Onchain`) and retrieval time. When no pool
 * data is available, renders an explicit unavailable state — never `$0`.
 */
export function TokenLiquidityPanel({
  pools,
  symbol,
}: {
  pools: PoolContextView;
  symbol: string;
}) {
  const deepest = pools.deepestPool;
  const topPools = pools.pools.slice(0, 5);

  return (
    <section className="card flex flex-col gap-3.5 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[13px] font-semibold text-ink-100">
            Liquidity &amp; pools
          </h2>
          {pools.freshness === "live" ? (
            <Badge tone="jade">live</Badge>
          ) : pools.freshness === "cached" ? (
            <Badge>cached</Badge>
          ) : (
            <Badge tone="amber">unavailable</Badge>
          )}
        </div>
        <span className="tnum text-[11px] text-ink-500">
          {pools.provider}
          {pools.retrievedAt ? ` · retrieved ${retrievedLabel(pools.retrievedAt)}` : ""}
        </span>
      </div>

      {pools.freshness === "unavailable" || !deepest ? (
        <p className="text-[12px] leading-relaxed text-ink-400">
          Onchain pool liquidity for {symbol} is currently unavailable
          {pools.error ? ` — ${pools.error}` : ""}. Values are withheld rather than shown as zero.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 rounded-lg border border-ink-800 bg-ink-950/60 p-3.5 sm:grid-cols-3">
            <div className="flex flex-col gap-0.5">
              <span className="text-[10.5px] uppercase tracking-wider text-ink-400">
                Deepest pool reserve
              </span>
              <span className="tnum text-[17px] font-semibold text-ink-50">
                {deepest.reserveInUsd === null ? "unavailable" : usd(deepest.reserveInUsd)}
              </span>
            </div>

            <div className="flex flex-col gap-0.5">
              <span className="text-[10.5px] uppercase tracking-wider text-ink-400">
                Deepest pool 24h volume
              </span>
              <span className="tnum text-[17px] font-semibold text-ink-100">
                {deepest.volume24hUsd === null ? "unavailable" : usd(deepest.volume24hUsd)}
              </span>
            </div>

            <div className="flex flex-col gap-0.5">
              <span className="text-[10.5px] uppercase tracking-wider text-ink-400">
                Primary venue
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[13px] font-medium text-ink-100">{deepest.poolName}</span>
                <Badge>{deepest.dex}</Badge>
              </div>
              <span className="tnum text-[10.5px] text-ink-500" title={deepest.poolAddress}>
                {abbreviateAddr(deepest.poolAddress)}
              </span>
            </div>
          </div>

          {topPools.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px]">
                <thead>
                  <tr className="border-b border-ink-800 text-[10.5px] uppercase tracking-wider text-ink-500">
                    <th className="pb-1.5 pr-3 font-medium">Pool</th>
                    <th className="pb-1.5 pr-3 font-medium">DEX</th>
                    <th className="pb-1.5 pr-3 text-right font-medium">Reserve (USD)</th>
                    <th className="pb-1.5 text-right font-medium">24h Volume</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-800/60">
                  {topPools.map((p) => (
                    <tr key={p.poolAddress}>
                      <td className="py-2 pr-3">
                        <div className="flex flex-col">
                          <span className="font-medium text-ink-200">{p.poolName}</span>
                          <span className="tnum text-[10.5px] text-ink-500" title={p.poolAddress}>
                            {abbreviateAddr(p.poolAddress)}
                          </span>
                        </div>
                      </td>
                      <td className="py-2 pr-3">
                        <Badge>{p.dex}</Badge>
                      </td>
                      <td className="tnum py-2 pr-3 text-right font-medium text-ink-100">
                        {p.reserveInUsd === null ? "—" : usd(p.reserveInUsd)}
                      </td>
                      <td className="tnum py-2 text-right text-ink-300">
                        {p.volume24hUsd === null ? "—" : usd(p.volume24hUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {pools.error ? (
            <p className="text-[11px] text-amber-400">
              Refresh failed ({pools.error.slice(0, 90)}) — showing last cached pool snapshot.
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

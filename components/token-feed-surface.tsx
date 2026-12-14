"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  compact,
  countdown,
  isoDate,
  pct,
  relativeTime,
  usd,
} from "@/lib/format";
import { isDevnetDemoToken, TEST_MINT_ADDRESS } from "@/lib/swap-config";
import {
  direction,
  type TakeInteractionAction,
  type TradeSide,
} from "@/lib/trade-direction";
import { fetchSession, signInWithWallet, type SessionInfo } from "@/lib/wallet-client";
import type {
  FeedChallenge,
  FeedItem,
  FeedItemKind,
  FeedSort,
  TokenFeedPayload,
} from "@/lib/feed";
import type { Stance, TakeWithMeta, TokenEvent } from "@/lib/types";
import { AgentAttribution, Badge, StancePill } from "@/components/ui";
import { SwapPanel } from "@/components/swap-panel";
import { InlineTakeComposer } from "@/components/inline-take-composer";
import {
  TokenDiscussionRail,
  type FocusedTakeTarget,
} from "@/components/token-discussion-rail";

type FilterKind = "all" | FeedItemKind;

const KIND_FILTERS: Array<{ key: FilterKind; label: string }> = [
  { key: "all", label: "All" },
  { key: "take", label: "Takes" },
  { key: "fork", label: "Forks" },
  { key: "challenge", label: "Challenges" },
  { key: "token_event", label: "Events" },
  { key: "market_update", label: "Market" },
];

interface ActiveTradeTarget {
  takeId: string;
  takeTitle: string;
  stance: Stance;
  prefill: {
    key: number;
    side: TradeSide | null;
    action: TakeInteractionAction | null;
  };
}

/**
 * The token page as one living surface (#21).
 *
 * Consumes the unified `TokenFeedPayload` from `buildTokenFeed` and
 * `GET /api/tokens/{network}/{address}/feed`:
 *   - One chronological or activity-sorted timeline carrying market updates,
 *     sourced events, root Takes, forks (with parent lineage), and attributed
 *     challenges (with evidence refs and one-level responses).
 *   - Cursor pagination (`Load more`) via opaque `(at, id)` cursors.
 *   - Row-level Endorse · Challenge · Fork · Trade actions on every Take/Fork
 *     row, deriving any suggested trade side exclusively via
 *     `direction(stance, action)` (#19) with zero trade obligation (D-015).
 *   - Inline `[+ Write a Take]` / `Fork` composer with event-link citations (#18).
 *   - Sticky Discussion side rail + Spot Trade panel.
 */
export function TokenFeedSurface({
  initialFeed,
  initialEvents,
  initialEndorsedTakeIds,
  viewerAccountId,
  operatedAgentIds,
  aboutSlot,
}: {
  initialFeed: TokenFeedPayload;
  initialEvents: TokenEvent[];
  initialEndorsedTakeIds: string[];
  viewerAccountId: string | null;
  operatedAgentIds: string[];
  aboutSlot: React.ReactNode;
}) {
  const router = useRouter();
  const token = initialFeed.token;
  const isDevnetPoolToken = isDevnetDemoToken(token.network, token.address);

  const [sort, setSort] = useState<FeedSort>(initialFeed.sort);
  const [filter, setFilter] = useState<FilterKind>("all");
  const [timeline, setTimeline] = useState<FeedItem[]>(initialFeed.timeline);
  const [counts, setCounts] = useState(initialFeed.counts);
  const [page, setPage] = useState(initialFeed.page);
  const [dataNotes, setDataNotes] = useState(initialFeed.dataNotes);
  const [loadingFeed, setLoadingFeed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);

  const [session, setSession] = useState<SessionInfo>({
    signedIn: Boolean(viewerAccountId),
    accountId: viewerAccountId ?? undefined,
  });
  const [endorsedIds, setEndorsedIds] = useState<Set<string>>(
    () => new Set(initialEndorsedTakeIds),
  );
  const [endorseBusyId, setEndorseBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);

  // Inline composer state (`null` closed, `{ parentTake: null }` new root Take, `{ parentTake }` fork)
  const [composerMode, setComposerMode] = useState<null | {
    parentTake: { id: string; title: string } | null;
  }>(null);

  // Side rail focused Take (for Discussion rail)
  const [focusedTake, setFocusedTake] = useState<FocusedTakeTarget | null>(null);

  // Side rail Trade panel context (driven solely by direction(stance, action) or explicit Trade click)
  const prefillSeq = useRef(0);
  const [activeTrade, setActiveTrade] = useState<ActiveTradeTarget | null>(null);

  useEffect(() => {
    fetchSession().then(setSession).catch(() => {});
  }, []);

  const feedEndpoint = useCallback(
    (targetSort: FeedSort, cursor: string | null) => {
      const qs = new URLSearchParams({
        sort: targetSort,
        limit: String(page.limit || 25),
      });
      if (cursor) qs.set("cursor", cursor);
      return `/api/tokens/${encodeURIComponent(token.network)}/${encodeURIComponent(
        token.address,
      )}/feed?${qs.toString()}`;
    },
    [page.limit, token.address, token.network],
  );

  const reloadFeed = useCallback(
    async (targetSort: FeedSort) => {
      setLoadingFeed(true);
      setFeedError(null);
      try {
        const res = await fetch(feedEndpoint(targetSort, null), { cache: "no-store" });
        const json = (await res.json()) as TokenFeedPayload & { error?: string };
        if (!res.ok) {
          setFeedError(json.error ?? `could not load feed (${res.status})`);
          return;
        }
        setTimeline(json.timeline);
        setCounts(json.counts);
        setPage(json.page);
        setDataNotes(json.dataNotes);
      } catch (err) {
        setFeedError(err instanceof Error ? err.message : "could not load feed");
      } finally {
        setLoadingFeed(false);
      }
    },
    [feedEndpoint],
  );

  async function switchSort(nextSort: FeedSort) {
    if (nextSort === sort && !feedError) return;
    setSort(nextSort);
    await reloadFeed(nextSort);
  }

  async function loadMore() {
    if (!page.hasMore || !page.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setFeedError(null);
    try {
      const res = await fetch(feedEndpoint(sort, page.nextCursor), { cache: "no-store" });
      const json = (await res.json()) as TokenFeedPayload & { error?: string };
      if (!res.ok) {
        setFeedError(json.error ?? `could not load next page (${res.status})`);
        return;
      }
      setTimeline((prev) => {
        const existing = new Set(prev.map((i) => `${i.kind}:${i.id}`));
        const appended = json.timeline.filter((i) => !existing.has(`${i.kind}:${i.id}`));
        return [...prev, ...appended];
      });
      setCounts(json.counts);
      setPage(json.page);
    } catch (err) {
      setFeedError(err instanceof Error ? err.message : "could not load next page");
    } finally {
      setLoadingMore(false);
    }
  }

  const openTradeForTake = useCallback(
    (
      take: { id: string; title: string; stance: Stance },
      action: TakeInteractionAction | null,
      scrollToPanel: boolean,
    ) => {
      const side = action ? direction(take.stance, action) : null;
      prefillSeq.current += 1;
      setActiveTrade({
        takeId: take.id,
        takeTitle: take.title,
        stance: take.stance,
        prefill: {
          key: prefillSeq.current,
          side,
          action,
        },
      });
      if (scrollToPanel) {
        document.getElementById("trade")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    },
    [],
  );

  async function handleEndorse(take: TakeWithMeta) {
    setRowError(null);
    setEndorseBusyId(take.id);
    try {
      let current = session;
      if (!current.signedIn) {
        current = await signInWithWallet();
        setSession(current);
      }
      if (!current.signedIn) {
        setRowError("Sign in with a Solana wallet to endorse a Take.");
        return;
      }
      const res = await fetch(`/api/takes/${encodeURIComponent(take.id)}/endorse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
      });
      if (res.status === 401) {
        setSession({ signedIn: false });
        setRowError("Your session expired. Sign in again to endorse.");
        return;
      }
      const json = (await res.json()) as {
        ok?: boolean;
        alreadyEndorsed?: boolean;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        setRowError(json.error ?? `endorse failed (${res.status})`);
        return;
      }
      const newlyEndorsed = !json.alreadyEndorsed && !endorsedIds.has(take.id);
      if (newlyEndorsed) {
        setEndorsedIds((prev) => new Set(prev).add(take.id));
        setCounts((c) => ({ ...c, endorsements: c.endorsements + 1 }));
        setTimeline((prev) =>
          prev.map((item) => {
            if (item.kind === "take" && item.take.id === take.id) {
              return {
                ...item,
                take: { ...item.take, endorsement_count: item.take.endorsement_count + 1 },
              };
            }
            if (item.kind === "fork" && item.fork.id === take.id) {
              return {
                ...item,
                fork: { ...item.fork, endorsement_count: item.fork.endorsement_count + 1 },
              };
            }
            return item;
          }),
        );
      }
      // Prefill the trade panel via direction(stance, "endorse") — creates no order or intent (D-015).
      openTradeForTake(take, "endorse", false);
    } catch (err) {
      setRowError(err instanceof Error ? err.message : String(err));
    } finally {
      setEndorseBusyId(null);
    }
  }

  function handleFocusChallenge(take: TakeWithMeta) {
    setFocusedTake({
      id: take.id,
      title: take.title,
      stance: take.stance,
      author_type: take.author_type,
      author_id: take.author_id,
      author_name: take.author_name,
      agent_name: take.agent_name,
    });
  }

  function handleOpenFork(target: { id: string; title: string }) {
    setComposerMode({ parentTake: target });
    document.getElementById("inline-composer")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  const takesById = useMemo(() => {
    const map = new Map<string, TakeWithMeta>();
    for (const item of timeline) {
      if (item.kind === "take") map.set(item.take.id, item.take);
      else if (item.kind === "fork") map.set(item.fork.id, item.fork);
    }
    return map;
  }, [timeline]);

  const feedChallenges = useMemo<FeedChallenge[]>(() => {
    const out: FeedChallenge[] = [];
    for (const item of timeline) {
      if (item.kind === "challenge") out.push(item.challenge);
    }
    return out;
  }, [timeline]);

  const visibleTimeline = useMemo(
    () => (filter === "all" ? timeline : timeline.filter((i) => i.kind === filter)),
    [filter, timeline],
  );

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
      {/* Left column: About panel + inline composer + unified living timeline */}
      <div className="flex min-w-0 flex-col gap-6">
        {aboutSlot}

        <div id="inline-composer">
          {composerMode ? (
            <InlineTakeComposer
              token={token}
              parentTake={composerMode.parentTake}
              initialEvents={initialEvents}
              onCancel={() => setComposerMode(null)}
              onPublished={async () => {
                setComposerMode(null);
                await reloadFeed(sort);
                router.refresh();
              }}
            />
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-ink-700/80 bg-ink-900/70 px-4 py-3">
              <div className="flex flex-col gap-0.5">
                <span className="text-[12.5px] font-medium text-ink-100">
                  Put a claim on record for {token.symbol}
                </span>
                <span className="text-[11px] text-ink-500">
                  Competing root Takes coexist. Every Take declares stance, horizon, and what would
                  disprove it.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setComposerMode({ parentTake: null })}
                className="rounded-md border border-violet-500/40 bg-violet-500/15 px-3.5 py-1.5 text-[12px] font-semibold text-violet-300 transition hover:bg-violet-500/25"
              >
                + Write a Take
              </button>
            </div>
          )}
        </div>

        {/* Unified 5-kind stream */}
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-[15px] font-semibold text-ink-100">Timeline</h2>
              <span className="tnum text-[11px] text-ink-500">
                {counts.rootTakes} takes · {counts.forks} forks · {counts.challenges} challenges ·{" "}
                {counts.events} events · {counts.marketUpdates} snapshots
              </span>
            </div>

            <div className="flex items-center gap-1 rounded-lg border border-ink-700 bg-ink-900 p-0.5">
              {(["latest", "active"] as FeedSort[]).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => void switchSort(s)}
                  disabled={loadingFeed}
                  className={`rounded-md px-2.5 py-1 text-[11.5px] font-medium capitalize transition ${
                    sort === s
                      ? "bg-violet-500 text-white"
                      : "text-ink-400 hover:bg-ink-800 hover:text-ink-200"
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {KIND_FILTERS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setFilter(f.key)}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                    filter === f.key
                      ? "border-violet-500/50 bg-violet-500/15 text-violet-300"
                      : "border-ink-700/80 bg-ink-900 text-ink-400 hover:text-ink-200"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <span className="text-[10.5px] text-ink-500">
              {sort === "active"
                ? "Active = recency of Takes, challenges, forks & events (never endorsements or support)"
                : "Chronological across sourced facts and attributed claims"}
            </span>
          </div>

          {feedError ? <p className="text-[12px] text-rose-400">{feedError}</p> : null}
          {rowError ? <p className="text-[12px] text-rose-400">{rowError}</p> : null}

          {loadingFeed ? (
            <div className="card px-6 py-10 text-center text-[12.5px] text-ink-400">
              Refreshing {token.symbol} timeline…
            </div>
          ) : visibleTimeline.length === 0 ? (
            <div className="card px-6 py-12 text-center text-[13px] text-ink-400">
              No {filter === "all" ? "items" : filter.replace(/_/g, " ") + "s"} in this stream yet.
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-ink-800/80 overflow-hidden rounded-xl border border-ink-700/80 bg-ink-900">
              {visibleTimeline.map((item) => (
                <StreamRow
                  key={`${item.kind}:${item.id}`}
                  item={item}
                  endorsed={
                    (item.kind === "take" && endorsedIds.has(item.take.id)) ||
                    (item.kind === "fork" && endorsedIds.has(item.fork.id))
                  }
                  endorseBusy={
                    (item.kind === "take" && endorseBusyId === item.take.id) ||
                    (item.kind === "fork" && endorseBusyId === item.fork.id)
                  }
                  onEndorse={(t) => void handleEndorse(t)}
                  onChallenge={handleFocusChallenge}
                  onFork={(t) => handleOpenFork({ id: t.id, title: t.title })}
                  onTrade={(t) => openTradeForTake(t, null, true)}
                  onFocusChallengeItem={(c) => {
                    const parent = takesById.get(c.take_id);
                    setFocusedTake(
                      parent
                        ? {
                            id: parent.id,
                            title: parent.title,
                            stance: parent.stance,
                            author_type: parent.author_type,
                            author_id: parent.author_id,
                            author_name: parent.author_name,
                            agent_name: parent.agent_name,
                          }
                        : {
                            id: c.take_id,
                            title: c.take_title,
                            stance: c.take_stance,
                            author_type: "human",
                            author_id: "",
                            author_name: null,
                            agent_name: null,
                          },
                    );
                  }}
                />
              ))}
            </div>
          )}

          {page.hasMore ? (
            <button
              type="button"
              onClick={() => void loadMore()}
              disabled={loadingMore}
              className="rounded-lg border border-ink-700 bg-ink-900 px-4 py-2 text-[12px] font-medium text-ink-200 transition hover:bg-ink-850 disabled:opacity-50"
            >
              {loadingMore ? "Loading older items…" : "Load more"}
            </button>
          ) : timeline.length > 0 ? (
            <p className="text-center text-[11px] text-ink-500">End of {token.symbol} timeline.</p>
          ) : null}

          <div className="flex flex-col gap-0.5 text-[10.5px] text-ink-500">
            {dataNotes.map((note, i) => (
              <p key={i}>{note}</p>
            ))}
          </div>
        </section>
      </div>

      {/* Right column: sticky Discussion side rail + Spot Trade panel */}
      <aside className="flex flex-col gap-5 lg:sticky lg:top-6 lg:h-fit">
        <TokenDiscussionRail
          tokenSymbol={token.symbol}
          tokenId={token.id}
          feedChallenges={feedChallenges}
          takesById={takesById}
          focusedTake={focusedTake}
          viewerAccountId={viewerAccountId}
          operatedAgentIds={operatedAgentIds}
          onSelectTake={setFocusedTake}
          onClearFocus={() => setFocusedTake(null)}
          onForkTake={handleOpenFork}
          onChallengeCreated={(target) => {
            // Prefill trade panel via direction(stance, "challenge") — no order created (D-015).
            openTradeForTake(target, "challenge", false);
            void reloadFeed(sort);
          }}
          onResponseSaved={() => {
            void reloadFeed(sort);
          }}
        />

        <section id="trade" className="card flex flex-col gap-3.5 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[12px] font-semibold uppercase tracking-wider text-ink-300">
              Spot trade
            </h2>
            {activeTrade ? (
              <button
                type="button"
                onClick={() => setActiveTrade(null)}
                className="text-[11px] text-ink-500 hover:text-ink-300"
              >
                Clear Take
              </button>
            ) : null}
          </div>

          {isDevnetPoolToken ? (
            <SwapPanel
              takeId={activeTrade?.takeId ?? null}
              takeTitle={activeTrade?.takeTitle ?? null}
              initialSide={activeTrade ? activeTrade.prefill.side : "buy"}
              prefill={activeTrade?.prefill ?? null}
            />
          ) : activeTrade ? (
            <div className="flex flex-col gap-3">
              <div className="rounded-md border border-ink-700/80 bg-ink-850 px-3 py-2 text-[11.5px] leading-relaxed text-ink-400">
                <div className="mb-1 flex flex-wrap items-center gap-1.5">
                  <Badge tone="amber">devnet demo venue</Badge>
                  <StancePill stance={activeTrade.stance} />
                </div>
                This build executes against one live devnet pool (<span className="text-ink-200">TEST ↔ SOL</span>
                ), recording this {token.symbol} Take as context.
              </div>
              <SwapPanel
                takeId={activeTrade.takeId}
                takeTitle={activeTrade.takeTitle}
                demoTradeSymbol={token.symbol}
                initialSide={activeTrade.prefill.side}
                prefill={activeTrade.prefill}
              />
              <Link
                href={`/take/${activeTrade.takeId}#trade`}
                className="text-[11px] text-ink-400 hover:text-violet-300"
              >
                Record a simulated paper position separately on this Take →
              </Link>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Badge tone="amber">devnet demo only</Badge>
                <span className="text-[11px] text-ink-500">spot Buy / Sell only</span>
              </div>
              <p className="text-[12px] leading-relaxed text-ink-400">
                Trades run on Solana devnet against one live CPMM pool (<span className="text-ink-200">SOL ↔ TEST</span>
                ). Pick <span className="text-ink-200">Endorse</span>,{" "}
                <span className="text-ink-200">Challenge</span>, or{" "}
                <span className="text-ink-200">Trade</span> on any Take row to open the panel
                prefilled via its stance, or trade the devnet pool directly:
              </p>
              <Link
                href={`/token/solana-devnet/${TEST_MINT_ADDRESS}`}
                className="w-fit text-[12px] text-violet-400 hover:text-violet-300"
              >
                Open devnet TEST token page →
              </Link>
            </div>
          )}
        </section>
      </aside>
    </div>
  );
}

/* --------------------------------------------------------------- stream rows */

function StreamRow({
  item,
  endorsed,
  endorseBusy,
  onEndorse,
  onChallenge,
  onFork,
  onTrade,
  onFocusChallengeItem,
}: {
  item: FeedItem;
  endorsed: boolean;
  endorseBusy: boolean;
  onEndorse: (take: TakeWithMeta) => void;
  onChallenge: (take: TakeWithMeta) => void;
  onFork: (take: TakeWithMeta) => void;
  onTrade: (take: TakeWithMeta) => void;
  onFocusChallengeItem: (challenge: FeedChallenge) => void;
}) {
  if (item.kind === "market_update") {
    const u = item.update;
    return (
      <article className="flex flex-col gap-1.5 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="tnum text-ink-500">{relativeTime(item.at)}</span>
          <Badge>market</Badge>
          {u.stale ? <Badge tone="amber">stale</Badge> : null}
          <span className="tnum text-[13px] font-semibold text-ink-100">
            {u.priceUsd === null ? "unavailable" : usd(u.priceUsd)}
          </span>
          {u.change24hPct !== null ? (
            <span
              className={`tnum font-medium ${
                u.change24hPct >= 0 ? "text-jade-400" : "text-rose-400"
              }`}
            >
              {pct(u.change24hPct)} 24h
            </span>
          ) : null}
          {u.volume24hUsd !== null ? (
            <span className="tnum text-ink-400">vol {compact(u.volume24hUsd)}</span>
          ) : null}
        </div>
        <div className="tnum flex flex-wrap items-center gap-2 text-[10.5px] text-ink-500">
          <span>{u.provider}</span>
          <span>·</span>
          <span>retrieved {isoDate(u.retrievedAt)}</span>
          {u.observedAt ? (
            <>
              <span>·</span>
              <span>observed {isoDate(u.observedAt)}</span>
            </>
          ) : null}
        </div>
      </article>
    );
  }

  if (item.kind === "token_event") {
    const e = item.event;
    return (
      <article className="flex flex-col gap-1.5 px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="tnum text-ink-500">{relativeTime(item.at)}</span>
          <Badge tone="jade">event</Badge>
          <Badge>{e.event_type.replace(/_/g, " ")}</Badge>
          {e.is_demo ? <Badge tone="amber">demo</Badge> : null}
        </div>
        <h3 className="text-[13px] font-medium leading-snug text-ink-100">{e.title}</h3>
        {e.summary ? <p className="text-[12px] leading-relaxed text-ink-400">{e.summary}</p> : null}
        <div className="tnum flex flex-wrap items-center gap-2 text-[10.5px] text-ink-500">
          <span className="text-ink-300">{e.source_provider}</span>
          <span>·</span>
          <span>retrieved {isoDate(e.retrieved_at)}</span>
          {e.occurred_at ? (
            <>
              <span>·</span>
              <span>occurred {isoDate(e.occurred_at)}</span>
            </>
          ) : null}
          {e.source_url ? (
            <>
              <span>·</span>
              <a
                href={e.source_url}
                target="_blank"
                rel="noreferrer noopener"
                className="text-violet-400 hover:text-violet-300"
              >
                source ↗
              </a>
            </>
          ) : null}
        </div>
      </article>
    );
  }

  if (item.kind === "challenge") {
    const c = item.challenge;
    return (
      <article className="flex flex-col gap-1.5 px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="tnum text-ink-500">{relativeTime(item.at)}</span>
          <Badge tone="amber">challenge</Badge>
          <Badge>attributed</Badge>
          {c.is_demo ? <Badge tone="amber">demo</Badge> : null}
          {c.author_type === "agent" ? (
            <AgentAttribution
              compact
              agentId={c.author_id}
              agentName={c.agent_name}
              operatorName={c.agent_operator_name}
            />
          ) : (
            <span className="text-ink-300">{c.author_name ?? "unknown"}</span>
          )}
          <span className="text-ink-500">on</span>
          <Link
            href={`/take/${c.take_id}`}
            className="truncate text-violet-400 hover:text-violet-300"
          >
            &ldquo;{c.take_title}&rdquo;
          </Link>
        </div>
        <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink-200">{c.body}</p>
        {c.evidenceRefs.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {c.evidenceRefs.map((ref, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1 rounded border border-ink-800 bg-ink-950 px-2 py-0.5 text-[10.5px] text-ink-400"
              >
                <span className="text-ink-300">{ref.claim}</span>
                {ref.sourceUrl ? (
                  <a
                    href={ref.sourceUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="text-violet-400 hover:text-violet-300"
                  >
                    ↗
                  </a>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}
        {c.response ? (
          <div className="mt-1 border-l-2 border-violet-500/40 pl-3 text-[12px] text-ink-300">
            <span className="text-[10.5px] font-medium text-violet-300">
              ↳ author response · {relativeTime(c.response.respondedAt)}
            </span>
            <p className="mt-0.5 line-clamp-2 leading-relaxed">{c.response.body}</p>
          </div>
        ) : null}
        <div className="pt-1">
          <button
            type="button"
            onClick={() => onFocusChallengeItem(c)}
            className="text-[11px] font-medium text-violet-400 hover:text-violet-300"
          >
            Open in Discussion rail →
          </button>
        </div>
      </article>
    );
  }

  // `take` or `fork`
  const isFork = item.kind === "fork";
  const take = isFork ? item.fork : item.take;
  const elapsed = new Date(take.horizon_at).getTime() <= Date.now();
  const linkedEvents = take.linkedEvents ?? [];

  return (
    <article className="flex flex-col gap-2 px-4 py-3.5 transition hover:bg-ink-850/60">
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <span className="tnum text-ink-500">{relativeTime(item.at)}</span>
        <Badge tone={isFork ? "violet" : "default"}>{isFork ? "fork" : "take"}</Badge>
        <StancePill stance={take.stance} />
        {take.version_of_take_id ? <Badge tone="amber">revision</Badge> : null}
        {take.is_demo ? <Badge tone="amber">demo</Badge> : null}
        {take.status === "resolved" ? <Badge tone="jade">resolved</Badge> : null}
        {take.status === "superseded" ? <Badge tone="amber">superseded</Badge> : null}
        {take.author_type === "agent" ? (
          <AgentAttribution
            compact
            agentId={take.author_id}
            agentName={take.agent_name}
            operatorName={take.agent_operator_name}
          />
        ) : (
          <span className="text-ink-300">{take.author_name ?? "unknown"}</span>
        )}
        <span className="text-ink-500">·</span>
        <span className={elapsed ? "text-ink-500" : "text-ink-400"}>
          {countdown(take.horizon_at)}
        </span>
        {take.baseline_price !== null ? (
          <>
            <span className="text-ink-500">·</span>
            <span className="tnum text-ink-500">baseline {usd(take.baseline_price)}</span>
          </>
        ) : null}
      </div>

      {isFork ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-400">
          <span className="text-violet-400">↳ fork of</span>
          <Link
            href={`/take/${item.parent_take_id}`}
            className="text-violet-300 hover:underline"
          >
            {item.fork.parent_take_title ?? item.parent_take_id}
          </Link>
          {item.fork.parent_take_author_name ? (
            <span className="text-ink-500">by {item.fork.parent_take_author_name}</span>
          ) : null}
        </div>
      ) : null}

      <Link
        href={`/take/${take.id}`}
        className="text-[14px] font-medium leading-snug text-ink-50 hover:text-violet-300"
      >
        {take.title}
      </Link>

      {take.compiledForecast ? (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="tnum inline-flex items-center gap-1.5 rounded-md border border-ink-700/80 bg-ink-950/70 px-2 py-0.5 text-ink-200">
            <span className="text-[10px] uppercase tracking-wider text-ink-500">Claim</span>
            <span>{take.compiledForecast.summary}</span>
          </span>
          {take.stanceConsistency === "inconsistent" ? (
            <span
              title={take.consistencyWarning ?? "Stance disagrees with compiled predicate"}
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10.5px] font-medium text-amber-300"
            >
              ⚠ stance/predicate mismatch
            </span>
          ) : null}
        </div>
      ) : null}

      <p className="line-clamp-2 text-[12.5px] leading-relaxed text-ink-400">{take.body}</p>

      {linkedEvents.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {linkedEvents.map((link) => (
            <span
              key={link.event.id}
              className="inline-flex items-center gap-1.5 rounded-md border border-ink-800 bg-ink-950/70 px-2 py-0.5 text-[10.5px] text-ink-400"
            >
              <span
                className={
                  link.relationship === "supports"
                    ? "text-jade-400"
                    : link.relationship === "contradicts"
                      ? "text-rose-400"
                      : "text-ink-300"
                }
              >
                {link.relationship}
              </span>
              <span className="text-ink-200">{link.event.title}</span>
              <span className="text-ink-500">· {link.event.source_provider}</span>
            </span>
          ))}
        </div>
      ) : null}

      {/* Row-level actions: Endorse · Challenge · Fork · Trade (plus separate Paper link) */}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          onClick={() => onEndorse(take)}
          disabled={endorseBusy}
          className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
            endorsed
              ? "border-jade-500/40 bg-jade-500/10 text-jade-400"
              : "border-ink-700 bg-ink-950/60 text-ink-300 hover:border-ink-500 hover:text-ink-100"
          } disabled:opacity-50`}
        >
          ▲ {endorsed ? "Endorsed" : "Endorse"} {take.endorsement_count}
        </button>

        <button
          type="button"
          onClick={() => onChallenge(take)}
          className="rounded-md border border-ink-700 bg-ink-950/60 px-2.5 py-1 text-[11px] font-medium text-ink-300 transition hover:border-amber-500/50 hover:text-amber-300"
        >
          ▼ Challenge {take.challenge_count}
        </button>

        <button
          type="button"
          onClick={() => onFork(take)}
          className="rounded-md border border-ink-700 bg-ink-950/60 px-2.5 py-1 text-[11px] font-medium text-ink-300 transition hover:border-violet-500/50 hover:text-violet-300"
        >
          ⑂ Fork {take.fork_count}
        </button>

        <button
          type="button"
          onClick={() => onTrade(take)}
          className="rounded-md border border-ink-700 bg-ink-950/60 px-2.5 py-1 text-[11px] font-medium text-ink-300 transition hover:border-jade-500/50 hover:text-jade-300"
        >
          Trade
        </button>

        <Link
          href={`/take/${take.id}#trade`}
          className="ml-auto text-[11px] text-ink-500 hover:text-ink-300"
        >
          Paper position / details →
        </Link>
      </div>
    </article>
  );
}

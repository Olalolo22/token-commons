"use client";

import { useCallback, useEffect, useState } from "react";
import { fetchSession, signInWithWallet, type SessionInfo } from "@/lib/wallet-client";
import { MAX_TAKE_EVENT_LINKS } from "@/lib/take-input";
import { Badge } from "@/components/ui";
import type {
  EventLinkRelationship,
  Stance,
  TakeEventLinkInput,
  Token,
  TokenEvent,
} from "@/lib/types";

/**
 * Inline Take & Fork composer for the unified token page (#21, #18).
 *
 * Opens right inside the token feed so the author can publish a competing root
 * Take or fork an existing Take — optionally citing up to 8 sourced feed events
 * (`eventLinks`) — without leaving the token page.
 */
export function InlineTakeComposer({
  token,
  parentTake,
  initialEvents,
  onCancel,
  onPublished,
}: {
  token: Pick<Token, "id" | "network" | "address" | "symbol" | "name">;
  parentTake: { id: string; title: string } | null;
  initialEvents: TokenEvent[];
  onCancel: () => void;
  onPublished: (takeId: string) => void;
}) {
  const [session, setSession] = useState<SessionInfo>({ signedIn: false });
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);

  const [title, setTitle] = useState(parentTake ? `Fork: ${parentTake.title.slice(0, 140)}` : "");
  const [body, setBody] = useState("");
  const [stance, setStance] = useState<Stance>("bullish");
  const [horizonDays, setHorizonDays] = useState(21);
  const [invalidations, setInvalidations] = useState("");
  const [wantForecast, setWantForecast] = useState(false);
  const [operator, setOperator] = useState<">" | ">=" | "<" | "<=">(">=");
  const [target, setTarget] = useState("");
  const [evidenceLines, setEvidenceLines] = useState("");

  const [availableEvents, setAvailableEvents] = useState<TokenEvent[]>(initialEvents);
  const [selectedLinks, setSelectedLinks] = useState<Record<string, EventLinkRelationship>>({});
  const [showEventsPicker, setShowEventsPicker] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    fetchSession().then(setSession).catch(() => setSession({ signedIn: false }));
  }, []);

  // Refresh linkable events via GET /api/tokens/{network}/{address}/events (#18)
  // when the event picker opens so newly ingested events are always selectable.
  useEffect(() => {
    if (!showEventsPicker) return;
    let cancelled = false;
    fetch(
      `/api/tokens/${encodeURIComponent(token.network)}/${encodeURIComponent(token.address)}/events?limit=50`,
      { cache: "no-store" },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { events?: TokenEvent[] } | null) => {
        if (!cancelled && json?.events) setAvailableEvents(json.events);
      })
      .catch(() => {
        /* keep initialEvents fallback */
      });
    return () => {
      cancelled = true;
    };
  }, [showEventsPicker, token.address, token.network]);

  const signIn = useCallback(async () => {
    setWalletError(null);
    setWalletBusy(true);
    try {
      const s = await signInWithWallet();
      setSession(s);
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : String(err));
    } finally {
      setWalletBusy(false);
    }
  }, []);

  const invalidationList = invalidations
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const linkedEntries: TakeEventLinkInput[] = Object.entries(selectedLinks).map(
    ([eventId, relationship]) => ({ eventId, relationship }),
  );

  const titleTooBrief = title.trim().length < 6;
  const bodyTooBrief = body.trim().length < 40;
  const invalidationsMissing = invalidationList.length === 0;
  const canSubmit =
    session.signedIn &&
    !submitting &&
    !titleTooBrief &&
    !bodyTooBrief &&
    !invalidationsMissing;

  function toggleEventLink(eventId: string) {
    setSelectedLinks((prev) => {
      if (prev[eventId]) {
        const next = { ...prev };
        delete next[eventId];
        return next;
      }
      if (Object.keys(prev).length >= MAX_TAKE_EVENT_LINKS) return prev;
      return { ...prev, [eventId]: "supports" };
    });
  }

  function setEventLinkRel(eventId: string, rel: EventLinkRelationship) {
    setSelectedLinks((prev) => ({ ...prev, [eventId]: rel }));
  }

  async function publish() {
    setSubmitError(null);
    setSubmitting(true);
    try {
      const evidence = evidenceLines
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 8)
        .map((claim) => ({ claim, kind: "market_metric" as const }));

      const payload = {
        tokenId: token.id,
        title: title.trim(),
        body: body.trim(),
        stance,
        horizonDays,
        invalidationConditions: invalidationList.slice(0, 6),
        forecast:
          wantForecast && target.trim() !== ""
            ? {
                metric: "price",
                operator,
                target: Number(target),
                quote_unit: "USD",
              }
            : null,
        parentTakeId: parentTake?.id ?? null,
        evidence,
        eventLinks: linkedEntries.slice(0, MAX_TAKE_EVENT_LINKS),
      };

      const res = await fetch("/api/takes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        takeId?: string;
        error?: string;
        issues?: string[];
      };

      if (res.status === 401) {
        setSession({ signedIn: false });
        setSubmitError("Your session expired. Sign in again to publish.");
        return;
      }
      if (!res.ok || !json.ok || !json.takeId) {
        setSubmitError(
          [json.error, ...(json.issues ?? [])].filter(Boolean).join(" · ") ||
            `publish failed (${res.status})`,
        );
        return;
      }
      onPublished(json.takeId);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="card flex flex-col gap-4 border-violet-500/40 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[14px] font-semibold text-ink-50">
            {parentTake ? `Fork Take on ${token.symbol}` : `Write a Take on ${token.symbol}`}
          </h2>
          {parentTake ? <Badge tone="violet">fork</Badge> : <Badge>new root take</Badge>}
        </div>
        <button
          type="button"
          onClick={onCancel}
          className="text-[11.5px] text-ink-400 hover:text-ink-200"
        >
          Close ✕
        </button>
      </div>

      {parentTake ? (
        <p className="rounded-md border border-violet-500/25 bg-violet-500/5 px-3 py-2 text-[12px] text-ink-300">
          Forking <span className="font-medium text-ink-100">&ldquo;{parentTake.title}&rdquo;</span>.
          A fork publishes a new independent Take with its own author, baseline, and evaluation — the
          parent stays untouched.
        </p>
      ) : null}

      {!session.signedIn ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-ink-700 bg-ink-850 px-3.5 py-2.5">
          <span className="text-[12px] text-ink-300">
            Sign in with your Solana wallet to attribute this Take. Signing proves address ownership
            and moves no funds.
          </span>
          <button
            type="button"
            onClick={() => void signIn()}
            disabled={walletBusy}
            className="rounded-md border border-violet-500/40 bg-violet-500/10 px-3 py-1.5 text-[12px] font-medium text-violet-300 hover:bg-violet-500/20 disabled:opacity-50"
          >
            {walletBusy ? "Waiting for wallet…" : "Sign in with wallet"}
          </button>
          {walletError ? <p className="w-full text-[11.5px] text-rose-400">{walletError}</p> : null}
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto_auto]">
        <label className="flex flex-col gap-1">
          <span className="text-[10.5px] font-medium uppercase tracking-wider text-ink-400">
            Title
          </span>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value.slice(0, 160))}
            placeholder={`Clear thesis headline for ${token.symbol}`}
            className="rounded-md border border-ink-700 bg-ink-850 px-3 py-2 text-[13px] text-ink-100 outline-none placeholder:text-ink-500 focus:border-violet-500"
          />
        </label>

        <div className="flex flex-col gap-1">
          <span className="text-[10.5px] font-medium uppercase tracking-wider text-ink-400">
            Stance
          </span>
          <div className="flex rounded-md border border-ink-700 bg-ink-850 p-0.5">
            {(["bullish", "bearish", "neutral"] as Stance[]).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setStance(s)}
                className={`rounded px-2.5 py-1.5 text-[11.5px] font-medium capitalize transition ${
                  stance === s
                    ? s === "bullish"
                      ? "bg-jade-500/20 text-jade-400"
                      : s === "bearish"
                        ? "bg-rose-500/20 text-rose-400"
                        : "bg-ink-700 text-ink-100"
                    : "text-ink-400 hover:text-ink-200"
                }`}
              >
                {s}
              </button>
            ))}
          </div>
        </div>

        <label className="flex flex-col gap-1">
          <span className="text-[10.5px] font-medium uppercase tracking-wider text-ink-400">
            Horizon (days)
          </span>
          <input
            type="number"
            min={1}
            max={365}
            value={horizonDays}
            onChange={(e) => setHorizonDays(Math.max(1, Math.min(365, Number(e.target.value) || 1)))}
            className="tnum w-24 rounded-md border border-ink-700 bg-ink-850 px-3 py-2 text-[13px] text-ink-100 outline-none focus:border-violet-500"
          />
        </label>
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-[10.5px] font-medium uppercase tracking-wider text-ink-400">
          Thesis ({body.trim().length}/40+ chars)
        </span>
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value.slice(0, 8000))}
          rows={4}
          placeholder="State the thesis clearly and anchor it to verifiable observations."
          className="w-full resize-y rounded-md border border-ink-700 bg-ink-850 px-3 py-2 text-[13px] text-ink-100 outline-none placeholder:text-ink-500 focus:border-violet-500"
        />
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-[10.5px] font-medium uppercase tracking-wider text-ink-400">
          Invalidation conditions (required, one per line, max 6)
        </span>
        <textarea
          value={invalidations}
          onChange={(e) => setInvalidations(e.target.value)}
          rows={2}
          placeholder="What concrete condition would prove this Take wrong?"
          className="w-full resize-y rounded-md border border-ink-700 bg-ink-850 px-3 py-2 text-[12.5px] text-ink-100 outline-none placeholder:text-ink-500 focus:border-violet-500"
        />
      </label>

      <div className="flex flex-col gap-2 rounded-lg border border-ink-800 bg-ink-950/50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowEventsPicker((v) => !v)}
            className="text-[11.5px] font-medium text-violet-400 hover:text-violet-300"
          >
            {showEventsPicker ? "▾" : "▸"} Cite feed events ({linkedEntries.length}/{MAX_TAKE_EVENT_LINKS})
          </button>
          <label className="flex items-center gap-1.5 text-[11.5px] text-ink-400">
            <input
              type="checkbox"
              checked={wantForecast}
              onChange={(e) => setWantForecast(e.target.checked)}
              className="accent-violet-500"
            />
            Add numeric USD price forecast
          </label>
        </div>

        {wantForecast ? (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className="text-[11.5px] text-ink-400">Price</span>
            <select
              value={operator}
              onChange={(e) => setOperator(e.target.value as ">" | ">=" | "<" | "<=")}
              className="rounded border border-ink-700 bg-ink-850 px-2 py-1 text-[12px] text-ink-100"
            >
              <option value=">=">&gt;=</option>
              <option value=">">&gt;</option>
              <option value="<=">&lt;=</option>
              <option value="<">&lt;</option>
            </select>
            <input
              type="number"
              step="any"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder="Target USD"
              className="tnum w-32 rounded border border-ink-700 bg-ink-850 px-2.5 py-1 text-[12px] text-ink-100 outline-none focus:border-violet-500"
            />
            <span className="text-[11.5px] text-ink-500">USD by horizon</span>
          </div>
        ) : null}

        {showEventsPicker ? (
          <div className="flex flex-col gap-1.5 border-t border-ink-800 pt-2">
            {availableEvents.length === 0 ? (
              <p className="text-[11.5px] text-ink-500">
                No sourced events recorded for {token.symbol} yet.
              </p>
            ) : (
              <ul className="flex max-h-44 flex-col gap-1.5 overflow-y-auto">
                {availableEvents.map((ev) => {
                  const chosenRel = selectedLinks[ev.id];
                  return (
                    <li
                      key={ev.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-ink-800 bg-ink-900 px-2.5 py-1.5 text-[11.5px]"
                    >
                      <label className="flex min-w-0 flex-1 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={Boolean(chosenRel)}
                          onChange={() => toggleEventLink(ev.id)}
                          className="accent-violet-500"
                        />
                        <span className="truncate text-ink-200">{ev.title}</span>
                        <span className="shrink-0 text-[10.5px] text-ink-500">
                          ({ev.source_provider})
                        </span>
                      </label>
                      {chosenRel ? (
                        <select
                          value={chosenRel}
                          onChange={(e) =>
                            setEventLinkRel(ev.id, e.target.value as EventLinkRelationship)
                          }
                          className="rounded border border-ink-700 bg-ink-850 px-1.5 py-0.5 text-[11px] text-ink-200"
                        >
                          <option value="supports">supports</option>
                          <option value="contradicts">contradicts</option>
                          <option value="context">context</option>
                        </select>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : null}
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-[10.5px] font-medium uppercase tracking-wider text-ink-400">
          Evidence claims (optional, one per line)
        </span>
        <textarea
          value={evidenceLines}
          onChange={(e) => setEvidenceLines(e.target.value)}
          rows={2}
          placeholder="Optional market observations linked to the CoinGecko baseline snapshot"
          className="w-full resize-y rounded-md border border-ink-700 bg-ink-850 px-3 py-1.5 text-[12px] text-ink-100 outline-none placeholder:text-ink-500 focus:border-violet-500"
        />
      </label>

      {submitError ? <p className="text-[12px] text-rose-400">{submitError}</p> : null}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-800 pt-3">
        <span className="text-[11.5px] text-ink-500">
          {!session.signedIn
            ? "Sign in with a wallet to publish."
            : titleTooBrief
              ? "Add a title of at least 6 characters."
              : bodyTooBrief
                ? `Add ${40 - body.trim().length} more characters of thesis.`
                : invalidationsMissing
                  ? "Name at least one invalidation condition."
                  : `Publishes on ${token.symbol} with a live CoinGecko baseline snapshot.`}
        </span>
        <button
          type="button"
          onClick={() => void publish()}
          disabled={!canSubmit}
          className="rounded-md bg-violet-500 px-4 py-1.5 text-[12px] font-semibold text-white transition hover:bg-violet-400 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {submitting ? "Publishing…" : parentTake ? "Publish Fork" : "Publish Take"}
        </button>
      </div>
    </section>
  );
}

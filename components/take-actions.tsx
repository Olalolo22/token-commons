"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { fetchSession, signInWithWallet, type SessionInfo } from "@/lib/wallet-client";
import {
  direction,
  TRADE_PREFILL_EVENT,
  type TakeInteractionAction,
  type TradePrefillDetail,
  type TradeSide,
} from "@/lib/trade-direction";
import type { Stance } from "@/lib/types";

/**
 * The interactive parts of a Take page: sign in, endorse, and post a challenge.
 *
 * Endorsing or challenging never obligates a trade, never creates a trade
 * intent, and never records a paper position (D-015). When the reader acts, we
 * derive any suggested trade side solely via `direction(stance, action)` (#19)
 * and optionally prefill the trade panel without executing anything.
 */
export function TakeActions({
  takeId,
  stance,
  initialEndorsed,
  endorsementCount,
}: {
  takeId: string;
  stance: Stance;
  initialEndorsed: boolean;
  endorsementCount: number;
}) {
  const router = useRouter();
  const [session, setSession] = useState<SessionInfo>({ signedIn: false });
  const [endorsed, setEndorsed] = useState(initialEndorsed);
  const [count, setCount] = useState(endorsementCount);
  const [busy, setBusy] = useState<null | "signin" | "endorse" | "challenge">(null);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [posted, setPosted] = useState(false);
  const [tradePrompt, setTradePrompt] = useState<{
    action: TakeInteractionAction;
    side: TradeSide | null;
  } | null>(null);

  useEffect(() => {
    fetchSession().then(setSession).catch(() => setSession({ signedIn: false }));
  }, []);

  const openTradePanel = useCallback(
    (action: TakeInteractionAction, scrollToPanel: boolean) => {
      const side = direction(stance, action);
      setTradePrompt({ action, side });
      const detail: TradePrefillDetail = { takeId, side, action };
      window.dispatchEvent(new CustomEvent<TradePrefillDetail>(TRADE_PREFILL_EVENT, { detail }));
      if (scrollToPanel) {
        document.getElementById("trade")?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    },
    [stance, takeId],
  );

  const signIn = useCallback(async () => {
    setError(null);
    setBusy("signin");
    try {
      const s = await signInWithWallet();
      setSession(s);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [router]);

  async function endorseNow() {
    setError(null);
    setBusy("endorse");
    try {
      const res = await fetch(`/api/takes/${takeId}/endorse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
      });
      if (res.status === 401) {
        setSession({ signedIn: false });
        setError("Your session expired. Sign in again to endorse.");
        return;
      }
      const json = (await res.json()) as { ok?: boolean; alreadyEndorsed?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        setError(json.error ?? `endorse failed (${res.status})`);
        return;
      }
      if (!json.alreadyEndorsed && !endorsed) setCount((c) => c + 1);
      setEndorsed(true);
      // Prefill the trade panel via direction(stance, "endorse") — creates no order or intent (D-015).
      openTradePanel("endorse", false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function postChallenge() {
    setError(null);
    const trimmed = comment.trim();
    if (trimmed.length < 2) {
      setError("Write at least a couple of characters.");
      return;
    }
    setBusy("challenge");
    try {
      const res = await fetch(`/api/takes/${takeId}/challenges`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: trimmed }),
      });
      if (res.status === 401) {
        setSession({ signedIn: false });
        setError("Your session expired. Sign in again to post a challenge.");
        return;
      }
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        setError(json.error ?? `could not post (${res.status})`);
        return;
      }
      setComment("");
      setPosted(true);
      // Prefill the trade panel via direction(stance, "challenge") — creates no order or intent (D-015).
      openTradePanel("challenge", false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (!session.signedIn) {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-[12px] leading-relaxed text-ink-400">
          Sign in with a Solana wallet to endorse this Take or challenge its reasoning. Signing proves
          you control the address; it does not approve a transaction or move funds.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={signIn}
            disabled={busy === "signin"}
            className="w-fit rounded-md border border-violet-500/40 bg-violet-500/10 px-3 py-1.5 text-[12px] font-medium text-violet-300 transition hover:bg-violet-500/20 disabled:opacity-50"
          >
            {busy === "signin" ? "Waiting for wallet…" : "Sign in to participate"}
          </button>
          <a
            href="#trade"
            className="w-fit rounded-md border border-ink-600 px-3 py-1.5 text-[12px] font-medium text-ink-300 transition hover:bg-ink-800 hover:text-ink-100"
          >
            Act on this Take →
          </a>
        </div>
        {error ? <p className="text-[11.5px] text-rose-400">{error}</p> : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={endorseNow}
          disabled={endorsed || busy === "endorse"}
          className={`rounded-md border px-3 py-1.5 text-[12px] font-medium transition ${
            endorsed
              ? "border-jade-500/40 bg-jade-500/10 text-jade-400"
              : "border-ink-600 bg-ink-800 text-ink-200 hover:bg-ink-700"
          } disabled:opacity-70`}
        >
          {endorsed ? `Endorsed · ${count}` : busy === "endorse" ? "Endorsing…" : `Endorse (${count})`}
        </button>
        <span className="text-[11px] text-ink-500">
          Endorsement says a Take is worth reading. It never affects the outcome score and creates no
          trade obligation.
        </span>
        <a
          href="#trade"
          className="rounded-md border border-ink-600 px-3 py-1.5 text-[12px] font-medium text-ink-300 transition hover:bg-ink-800 hover:text-ink-100"
        >
          Act on it →
        </a>
      </div>

      {tradePrompt ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-violet-500/30 bg-violet-500/5 px-3 py-2 text-[12px] text-ink-300">
          <span>
            {tradePrompt.side === "buy"
              ? "Trade panel prefilled to Buy (optional spot swap)."
              : tradePrompt.side === "sell"
                ? "Trade panel prefilled to Sell (optional spot swap out — requires holding the token)."
                : "Trade panel opened with no side selected for this neutral Take."}
          </span>
          <button
            type="button"
            onClick={() => openTradePanel(tradePrompt.action, true)}
            className="rounded-md border border-violet-500/40 bg-violet-500/10 px-2.5 py-1 text-[11.5px] font-medium text-violet-300 hover:bg-violet-500/20"
          >
            {tradePrompt.side === "buy"
              ? "Review Buy →"
              : tradePrompt.side === "sell"
                ? "Review Sell →"
                : "Open trade panel →"}
          </button>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <label className="text-[11px] font-medium uppercase tracking-wider text-ink-400">
          Challenge this reasoning
        </label>
        <textarea
          value={comment}
          onChange={(e) => setComment(e.target.value.slice(0, 4000))}
          rows={3}
          placeholder="Where is the argument wrong? A challenge is a one-level objection — to fork it into your own Take, use Fork."
          className="w-full resize-y rounded-md border border-ink-700 bg-ink-850 px-2.5 py-2 text-[13px] text-ink-100 outline-none placeholder:text-ink-500 focus:border-violet-500"
        />
        <div className="flex items-center justify-between gap-3">
          <span className="text-[11px] text-ink-500">
            {posted ? "Posted. It appears below." : `${comment.trim().length}/4000`}
          </span>
          <button
            type="button"
            onClick={postChallenge}
            disabled={busy === "challenge" || comment.trim().length < 2}
            className="rounded-md bg-violet-500 px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:bg-violet-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy === "challenge" ? "Posting…" : "Post challenge"}
          </button>
        </div>
        {error ? <p className="text-[11.5px] text-rose-400">{error}</p> : null}
      </div>
    </div>
  );
}

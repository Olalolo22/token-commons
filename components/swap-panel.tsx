"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Transaction } from "@solana/web3.js";
import { formatAtoms, parseDecimalToAtoms } from "@/lib/swap-amounts";
import { fetchSession, signInWithWallet, solanaProvider } from "@/lib/wallet-client";
import {
  POOL_VENUE_LABEL,
  SWAP_SLIPPAGE_PRESETS_BPS,
  explorerTxUrl,
  abbreviateAddress,
} from "@/lib/swap-config";
import {
  TRADE_PREFILL_EVENT,
  tradePrefillCaption,
  type TakeInteractionAction,
  type TradePrefillDetail,
  type TradeSide,
} from "@/lib/trade-direction";
import { Badge } from "@/components/ui";

/**
 * The swap panel: a real devnet swap a reader can execute from a token page or
 * from a Take, gated so that nothing is ever shown as confirmed before the
 * chain says it is.
 *
 * The sequence is deliberately explicit:
 *   1. quote  — reserves read server-side at request time
 *   2. review — the server rebuilds and SIMULATES; a failed simulation blocks
 *               signing and shows the program logs
 *   3. sign   — the wallet approves or refuses; the server never holds a key
 *   4. submit — broadcast, then poll for confirmation; only a confirmed
 *               signature is rendered as success
 *
 * Copy rules from PRODUCT §5 / §11 (D-006, D-015): spot swap only. `Buy` and
 * `Sell` mean spot swap in and spot swap out (requiring the user to hold the
 * token). No borrow, no leverage, and no liquidation.
 */

interface VenueLeg {
  mint: string;
  symbol: string;
  decimals: number;
}

interface PoolInfo {
  venue: string;
  pool: string;
  cluster: string;
  token: VenueLeg;
  quote: VenueLeg;
  reserves: { token: string; quote: string };
  fetchedAt: string;
}

interface QuoteView {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  minReceived: string;
  priceImpactPct: number;
  feeAmount: string;
  inputDecimals: number;
  outputDecimals: number;
  slippageBps: number;
  poolId: string;
  cluster: string;
  expiresAt: string;
}

interface SimulationResult {
  ok: boolean;
  error: string | null;
  logs: string[];
}

interface BuiltSwap {
  quote: QuoteView;
  simulation: SimulationResult;
  transaction: string;
  note: string;
}

interface Receipt {
  ok: boolean;
  signature: string | null;
  slot: number | null;
  error: string | null;
  explorer: string | null;
  tradeIntentId: string | null;
  note: string | null;
}

/** Symbols differ per venue; compare loosely so the caveat only appears when it applies. */
function isSameAsset(a: string, b: string): boolean {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function SwapPanel({
  takeId = null,
  takeTitle = null,
  demoTradeSymbol = null,
  initialSide = "buy",
  prefill = null,
}: {
  /** When set, the confirmed receipt is linked to this Take (trade_intents.take_id). */
  takeId?: string | null;
  takeTitle?: string | null;
  /**
   * The token the Take is about, when it differs from the token this pool
   * trades. Present only to say so on the panel: what is being swapped is the
   * pool's token, and the Take is context.
   */
  demoTradeSymbol?: string | null;
  /**
   * Optional prefilled side (`"buy"`, `"sell"`, or `null` for no side selected).
   * Prefilling never creates an order, moves funds, or records a position (D-015).
   */
  initialSide?: TradeSide | null;
  /**
   * Controlled prefill trigger (e.g. from row-level Endorse/Challenge/Trade on
   * the unified token feed surface). Changing `key` updates the selected side
   * without submitting anything or creating any intent.
   */
  prefill?: {
    key: number;
    side: TradeSide | null;
    action: TakeInteractionAction | null;
  } | null;
}) {
  const [pool, setPool] = useState<PoolInfo | null>(null);
  const [poolError, setPoolError] = useState<string | null>(null);
  const [side, setSide] = useState<TradeSide | null>(initialSide);
  const [prefillNote, setPrefillNote] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [slippageBps, setSlippageBps] = useState<number>(100);

  const [quote, setQuote] = useState<QuoteView | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);

  const [built, setBuilt] = useState<BuiltSwap | null>(null);
  const [building, setBuilding] = useState(false);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [builtKey, setBuiltKey] = useState<string | null>(null);

  const [signing, setSigning] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [signError, setSignError] = useState<string | null>(null);

  const quoteSeq = useRef(0);

  useEffect(() => {
    if (!prefill) return;
    setSide(prefill.side);
    setPrefillNote(prefill.action ? tradePrefillCaption(prefill.side, prefill.action) : null);
    setBuilt(null);
    setBuiltKey(null);
    setReceipt(null);
    setSignError(null);
    setBuildError(null);
  }, [prefill]);

  // Accept optional prefill from endorse/challenge on the same Take (#19).
  // Pure UI state update: creates no order, moves no funds, records no intent.
  useEffect(() => {
    if (!takeId) return;
    function onPrefill(event: Event) {
      const detail = (event as CustomEvent<TradePrefillDetail>).detail;
      if (!detail || detail.takeId !== takeId) return;
      setSide(detail.side);
      setPrefillNote(tradePrefillCaption(detail.side, detail.action));
      setBuilt(null);
      setBuiltKey(null);
      setReceipt(null);
      setSignError(null);
      setBuildError(null);
    }
    window.addEventListener(TRADE_PREFILL_EVENT, onPrefill);
    return () => {
      window.removeEventListener(TRADE_PREFILL_EVENT, onPrefill);
    };
  }, [takeId]);

  const loadPool = useCallback(async () => {
    setPoolError(null);
    try {
      const res = await fetch("/api/trades/quote", { cache: "no-store" });
      const json = (await res.json()) as Partial<PoolInfo> & { ok?: boolean; error?: string };
      if (!res.ok || !json.ok || !json.token || !json.quote || !json.pool) {
        setPool(null);
        setPoolError(json.error ?? `could not read the devnet pool (${res.status})`);
        return;
      }
      setPool({
        venue: json.venue ?? POOL_VENUE_LABEL,
        pool: json.pool,
        cluster: json.cluster ?? "devnet",
        token: json.token,
        quote: json.quote,
        reserves: json.reserves ?? { token: "0", quote: "0" },
        fetchedAt: json.fetchedAt ?? new Date().toISOString(),
      });
    } catch (err) {
      setPool(null);
      setPoolError(err instanceof Error ? err.message : "could not read the devnet pool");
    }
  }, []);

  useEffect(() => {
    void loadPool();
  }, [loadPool]);

  const inputLeg = pool && side ? (side === "buy" ? pool.quote : pool.token) : null;
  const outputLeg = pool && side ? (side === "buy" ? pool.token : pool.quote) : null;

  const atoms = useMemo(() => {
    if (!inputLeg) return null;
    return parseDecimalToAtoms(amount, inputLeg.decimals);
  }, [amount, inputLeg]);

  const amountProblem = useMemo(() => {
    if (amount.trim() === "") return null;
    if (atoms === null && inputLeg) {
      return `Enter an amount with at most ${inputLeg.decimals} decimal places.`;
    }
    return null;
  }, [amount, atoms, inputLeg]);

  // A quote is a snapshot of reserves. Any change to what it priced invalidates
  // both the quote and any transaction built from it.
  const paramsKey = `${side ?? "none"}:${amount.trim()}:${slippageBps}`;

  useEffect(() => {
    if (!pool || !side || atoms === null || inputLeg === null) {
      setQuote(null);
      setQuoteError(null);
      setQuoting(false);
      return;
    }

    const seq = ++quoteSeq.current;
    setQuoting(true);
    setQuoteError(null);

    const timer = setTimeout(async () => {
      try {
        const res = await fetch("/api/trades/quote", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            inputMint: inputLeg.mint,
            amountIn: atoms.toString(),
            slippageBps,
          }),
        });
        const json = (await res.json()) as { ok?: boolean; quote?: QuoteView; error?: string };
        if (seq !== quoteSeq.current) return;
        if (!res.ok || !json.ok || !json.quote) {
          setQuote(null);
          setQuoteError(json.error ?? `quote failed (${res.status})`);
          return;
        }
        setQuote(json.quote);
      } catch (err) {
        if (seq !== quoteSeq.current) return;
        setQuote(null);
        setQuoteError(err instanceof Error ? err.message : "quote failed");
      } finally {
        if (seq === quoteSeq.current) setQuoting(false);
      }
    }, 450);

    return () => {
      clearTimeout(timer);
    };
  }, [atoms, inputLeg, pool, side, slippageBps]);

  useEffect(() => {
    if (builtKey !== null && builtKey !== paramsKey) {
      setBuilt(null);
      setBuildError(null);
      setReceipt(null);
      setSignError(null);
    }
  }, [builtKey, paramsKey]);

  const quoteExpired = quote ? new Date(quote.expiresAt).getTime() < Date.now() : false;

  async function review() {
    if (!pool || !side || atoms === null || !inputLeg || !quote) return;
    setBuilding(true);
    setBuildError(null);
    setReceipt(null);
    setSignError(null);
    try {
      let session = await fetchSession();
      if (!session.signedIn || !session.walletAddress) {
        // A trade record is tied to the wallet that signed it, so the session
        // must exist before a quote is turned into a transaction. This asks the
        // wallet for a login signature; nothing is broadcast by it.
        session = await signInWithWallet();
      }
      if (!session.signedIn || !session.walletAddress) {
        setBuildError("Sign in with the wallet you will trade from — the trade record is tied to it.");
        return;
      }
      const res = await fetch("/api/trades/build", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user: session.walletAddress,
          inputMint: inputLeg.mint,
          amountIn: atoms.toString(),
          slippageBps,
        }),
      });
      const json = (await res.json()) as Partial<BuiltSwap> & { ok?: boolean; error?: string };
      if (!res.ok || !json.ok || !json.quote || !json.transaction || !json.simulation) {
        setBuilt(null);
        setBuildError(json.error ?? `could not build the transaction (${res.status})`);
        return;
      }
      setBuilt({
        quote: json.quote,
        simulation: json.simulation,
        transaction: json.transaction,
        note: json.note ?? "",
      });
      setBuiltKey(paramsKey);
    } catch (err) {
      setBuilt(null);
      setBuildError(err instanceof Error ? err.message : "could not build the transaction");
    } finally {
      setBuilding(false);
    }
  }

  async function signAndSubmit() {
    if (!built || !side || built.simulation.ok !== true) return;
    setSignError(null);
    setSubmitting(true);
    try {
      let session = await fetchSession();
      if (!session.signedIn) {
        session = await signInWithWallet();
      }
      if (!session.signedIn) {
        setSignError("Sign-in did not complete, so nothing was sent.");
        return;
      }

      const provider = solanaProvider();
      if (!provider || typeof provider.signTransaction !== "function") {
        setSignError(
          "No wallet that can sign transactions was found in this browser. Install Phantom, or open this page in a wallet browser.",
        );
        return;
      }

      const unsigned = Transaction.from(base64ToBytes(built.transaction));
      setSigning(true);
      let signed: Transaction;
      try {
        signed = await provider.signTransaction(unsigned);
      } catch (err) {
        setSignError(
          `Signature rejected in the wallet — nothing was broadcast. ${
            err instanceof Error ? err.message : ""
          }`.trim(),
        );
        return;
      } finally {
        setSigning(false);
      }

      // The wallet has already approved and the bytes are signed. If the submit
      // call itself fails, the transaction may still have reached the network,
      // so this must not read as "nothing happened" — telling the user to sign
      // again could send a second swap.
      let res: Response;
      let json: {
        ok?: boolean;
        signature?: string;
        slot?: number | null;
        error?: string | null;
        explorer?: string;
        tradeIntentId?: string;
        message?: string;
      };
      try {
        res = await fetch("/api/trades/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            signedTransaction: bytesToBase64(signed.serialize()),
            takeId,
            action: side,
            inputMint: built.quote.inputMint,
            outputMint: built.quote.outputMint,
            inputAmount: built.quote.inAmount,
            quoteJson: JSON.stringify(built.quote),
          }),
        });
        json = (await res.json()) as typeof json;
      } catch {
        setReceipt({
          ok: false,
          signature: null,
          slot: null,
          error:
            "This transaction was signed and sent, but its confirmation could not be read. Check the explorer before trying again — signing a second time could send a second swap.",
          explorer: null,
          tradeIntentId: null,
          note: null,
        });
        return;
      }

      if (!res.ok && !json.signature) {
        setReceipt({
          ok: false,
          signature: null,
          slot: null,
          error: json.error ?? `submission failed (${res.status})`,
          explorer: null,
          tradeIntentId: json.tradeIntentId ?? null,
          note: null,
        });
        return;
      }

      setReceipt({
        ok: json.ok === true,
        signature: json.signature ?? null,
        slot: json.slot ?? null,
        error: json.error ?? null,
        explorer: json.explorer ?? null,
        tradeIntentId: json.tradeIntentId ?? null,
        note: json.message ?? null,
      });
    } catch (err) {
      setSignError(err instanceof Error ? err.message : "could not sign the transaction");
    } finally {
      setSubmitting(false);
    }
  }

  function reset() {
    setBuilt(null);
    setBuiltKey(null);
    setReceipt(null);
    setSignError(null);
    setBuildError(null);
    setAmount("");
    void loadPool();
  }

  const fmt = (v: string | bigint, decimals: number) => formatAtoms(typeof v === "string" ? BigInt(v) : v, decimals);

  const canReview =
    !building &&
    !quoting &&
    side !== null &&
    quote !== null &&
    !quoteExpired &&
    atoms !== null &&
    amountProblem === null &&
    built === null;

  const busy = building || submitting || signing;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-ink-100">Spot swap</span>
          <Badge tone="amber">devnet</Badge>
        </div>
        {pool ? (
          <a
            href={`https://explorer.solana.com/address/${pool.pool}?cluster=devnet`}
            target="_blank"
            rel="noreferrer noopener"
            className="tnum text-[11px] text-ink-500 hover:text-ink-300"
          >
            {pool.venue} · pool {abbreviateAddress(pool.pool)}
          </a>
        ) : null}
      </div>

      <p className="text-[11.5px] leading-relaxed text-ink-500">
        A spot swap on Solana devnet against a live pool. Test tokens only — no real funds move. Buy
        and Sell are spot swaps only (selling requires holding the token; no borrow, leverage, or
        liquidation), and no wallet is ever signed on your behalf.
        {pool ? (
          <>
            {" "}
            It trades <span className="text-ink-300">{pool.token.symbol}</span> against{" "}
            <span className="text-ink-300">{pool.quote.symbol}</span>
            {demoTradeSymbol && !isSameAsset(demoTradeSymbol, pool.token.symbol) ? (
              <>
                {" "}
                — not <span className="text-ink-300">{demoTradeSymbol}</span>
              </>
            ) : null}
            .
          </>
        ) : null}
      </p>

      {prefillNote ? (
        <p className="rounded-md border border-jade-500/25 bg-jade-500/5 px-3 py-2 text-[11.5px] text-ink-200">
          {prefillNote}
        </p>
      ) : null}

      {takeId ? (
        <p className="rounded-md border border-violet-500/25 bg-violet-500/5 px-3 py-2 text-[11.5px] text-ink-300">
          <span className="text-violet-300">Attached to this Take.</span>{" "}
          {takeTitle ? <span className="text-ink-200">{takeTitle}</span> : null} The confirmed receipt
          records the Take as context; it does not change the Take&apos;s evaluation.
        </p>
      ) : null}

      {poolError ? (
        <div className="rounded-md border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-[12px] text-rose-300">
          The devnet pool could not be read, so no quote can be offered: {poolError}
          <button
            type="button"
            onClick={() => void loadPool()}
            className="ml-2 underline decoration-dotted hover:text-rose-200"
          >
            Retry
          </button>
        </div>
      ) : null}

      {pool ? (
        <>
          <div className="grid grid-cols-2 gap-1 rounded-lg border border-ink-700 bg-ink-850 p-1">
            {(["buy", "sell"] as TradeSide[]).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => {
                  setSide(s);
                  setPrefillNote(null);
                }}
                disabled={busy}
                aria-pressed={side === s}
                className={`rounded-md px-3 py-2 text-[12.5px] font-medium transition ${
                  side === s
                    ? "bg-violet-500 text-white"
                    : "text-ink-300 hover:bg-ink-800 hover:text-ink-100"
                } disabled:opacity-60`}
              >
                {s === "buy" ? `Buy ${pool.token.symbol}` : `Sell ${pool.token.symbol}`}
              </button>
            ))}
          </div>

          {side === null ? (
            <p className="text-[11.5px] text-ink-400">
              No side selected. Choose <span className="text-ink-200">Buy</span> or{" "}
              <span className="text-ink-200">Sell</span> above to preview a spot swap.
            </p>
          ) : side === "sell" ? (
            <p className="text-[11px] text-ink-500">
              Spot sell swaps out {pool.token.symbol} already held in your wallet.
            </p>
          ) : null}

          <div className="flex flex-col gap-2">
            <div className="text-[11px] uppercase tracking-wider text-ink-400">You pay</div>
            <div className="flex items-center gap-2 rounded-md border border-ink-700 bg-ink-850 px-3 py-2 focus-within:border-violet-500">
              <input
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value.slice(0, 32))}
                disabled={busy || side === null}
                placeholder="0.00"
                className="tnum w-full bg-transparent text-[16px] text-ink-50 outline-none placeholder:text-ink-500 disabled:opacity-50"
                aria-label="Amount to spend"
              />
              <span className="text-[12px] font-medium text-ink-300">{inputLeg?.symbol ?? "—"}</span>
            </div>
            {amountProblem ? <span className="text-[11.5px] text-rose-400">{amountProblem}</span> : null}
            <div className="flex items-center gap-2 text-[11px] text-ink-500">
              <span>Slippage tolerance</span>
              {SWAP_SLIPPAGE_PRESETS_BPS.map((bps) => (
                <button
                  key={bps}
                  type="button"
                  onClick={() => setSlippageBps(bps)}
                  disabled={busy}
                  className={`rounded border px-1.5 py-0.5 ${
                    slippageBps === bps
                      ? "border-violet-500/50 bg-violet-500/10 text-violet-300"
                      : "border-ink-700 text-ink-400 hover:text-ink-200"
                  }`}
                >
                  {(bps / 100).toFixed(bps % 100 === 0 ? 1 : 2)}%
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1.5 rounded-lg border border-ink-700/80 bg-ink-900 px-3 py-2.5">
            <Row
              label="You receive (estimated)"
              value={
                quoting && !quote
                  ? "quoting…"
                  : quote
                    ? `${fmt(quote.outAmount, quote.outputDecimals)} ${outputLeg?.symbol}`
                    : "—"
              }
              strong
            />
            <Row
              label={`Minimum received at ${(slippageBps / 100).toFixed(2)}% slippage`}
              value={quote ? `${fmt(quote.minReceived, quote.outputDecimals)} ${outputLeg?.symbol}` : "—"}
            />
            <Row
              label="Price impact"
              value={quote ? `${quote.priceImpactPct.toFixed(2)}%` : "—"}
              tone={quote && quote.priceImpactPct >= 5 ? "rose" : undefined}
            />
            <Row
              label="Pool fee (0.25%)"
              value={quote ? `${fmt(quote.feeAmount, quote.inputDecimals)} ${inputLeg?.symbol}` : "—"}
            />
            <Row label="Route" value={`${POOL_VENUE_LABEL} · ${pool.cluster}`} />
          </div>

          {quoteError ? (
            <p className="text-[11.5px] text-rose-400">Quote failed: {quoteError}</p>
          ) : null}

          {quoteExpired && quote ? (
            <p className="text-[11.5px] text-amber-400">
              This quote is older than its 30-second window. Change the amount or press Review again to
              re-price against current reserves.
            </p>
          ) : null}

          {built === null ? (
            receipt === null ? (
              <button
                type="button"
                onClick={() => void review()}
                disabled={!canReview}
                className="rounded-md bg-violet-500 px-3.5 py-2 text-[12.5px] font-semibold text-white transition hover:bg-violet-400 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {building ? "Simulating…" : "Review and sign"}
              </button>
            ) : null
          ) : built.simulation.ok ? (
            receipt === null ? (
              <div className="flex flex-col gap-3 rounded-lg border border-jade-500/30 bg-jade-500/5 p-3">
                <div className="flex items-center gap-2">
                  <Badge tone="jade">simulated ok</Badge>
                  <span className="text-[11.5px] text-ink-400">
                    Re-priced and simulated just now — sign to execute.
                  </span>
                </div>
                <div className="flex flex-col gap-1 text-[12px] text-ink-200">
                  <span className="tnum">
                    Pay {fmt(built.quote.inAmount, built.quote.inputDecimals)} {inputLeg?.symbol} → receive at
                    least {fmt(built.quote.minReceived, built.quote.outputDecimals)} {outputLeg?.symbol}
                  </span>
                  <span className="text-[11px] text-ink-500">
                    Your wallet will ask you to approve exactly this transaction. Nothing has been sent yet.
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void signAndSubmit()}
                    disabled={submitting}
                    className="rounded-md bg-jade-500 px-3.5 py-2 text-[12.5px] font-semibold text-ink-950 transition hover:bg-jade-400 disabled:opacity-50"
                  >
                    {submitting ? "Submitting…" : signing ? "Waiting for wallet…" : "Sign transaction"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBuilt(null);
                      setBuiltKey(null);
                      setSignError(null);
                    }}
                    disabled={submitting}
                    className="rounded-md border border-ink-600 bg-ink-800 px-3 py-2 text-[12px] text-ink-200 transition hover:bg-ink-700 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : null
          ) : (
            <div className="flex flex-col gap-2 rounded-lg border border-rose-500/40 bg-rose-500/5 p-3">
              <div className="flex items-center gap-2">
                <Badge tone="rose">simulation failed</Badge>
                <span className="text-[11.5px] text-rose-300">
                  Signing is blocked — this transaction would not succeed, and nothing was sent.
                </span>
              </div>
              {built.simulation.error ? (
                <p className="tnum text-[11px] text-rose-300">{built.simulation.error}</p>
              ) : null}
              <pre className="max-h-40 overflow-auto rounded border border-ink-800 bg-ink-950 p-2 text-[10.5px] leading-relaxed text-ink-400">
                {built.simulation.logs.length > 0 ? built.simulation.logs.join("\n") : "(no program logs)"}
              </pre>
              <p className="text-[11px] leading-relaxed text-ink-500">
                The most common cause is an unfunded devnet wallet: the fee payer needs devnet SOL for the
                swap and the account rent. Nothing was signed, so nothing was lost.
              </p>
              <button
                type="button"
                onClick={() => {
                  setBuilt(null);
                  setBuiltKey(null);
                }}
                className="w-fit rounded-md border border-ink-600 bg-ink-800 px-3 py-1.5 text-[11.5px] text-ink-200 hover:bg-ink-700"
              >
                Dismiss and re-quote
              </button>
            </div>
          )}

          {buildError ? <p className="text-[11.5px] text-rose-400">{buildError}</p> : null}
          {signError ? <p className="text-[11.5px] text-rose-400">{signError}</p> : null}

          {receipt ? (
            receipt.ok ? (
              <div className="flex flex-col gap-2 rounded-lg border border-jade-500/40 bg-jade-500/10 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="jade">confirmed on solana devnet</Badge>
                  {receipt.slot !== null ? (
                    <span className="tnum text-[11px] text-ink-400">slot {receipt.slot}</span>
                  ) : null}
                </div>
                <p className="text-[12px] text-ink-200">
                  Verified from the chain by <span className="tnum">getSignatureStatuses</span>, not by
                  this page.
                </p>
                <div className="flex flex-wrap items-center gap-3 text-[11.5px]">
                  {receipt.signature ? (
                    <a
                      href={receipt.explorer ?? explorerTxUrl(receipt.signature)}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="tnum text-violet-400 hover:text-violet-300"
                    >
                      {abbreviateAddress(receipt.signature)} · explorer ↗
                    </a>
                  ) : null}
                  {takeId ? (
                    <Link href={`/take/${takeId}`} className="text-violet-400 hover:text-violet-300">
                      ← back to the Take
                    </Link>
                  ) : null}
                  <button
                    type="button"
                    onClick={reset}
                    className="text-ink-400 underline decoration-dotted hover:text-ink-200"
                  >
                    Swap again
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2 rounded-lg border border-rose-500/40 bg-rose-500/5 p-3">
                <Badge tone="rose">not confirmed</Badge>
                <p className="text-[12px] text-rose-200">
                  {receipt.error ?? "the transaction was broadcast but did not confirm."}
                </p>
                <p className="text-[11px] text-ink-500">
                  No trade is shown as executed. The intent is recorded as failed; check the explorer
                  before retrying.
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  {receipt.explorer ? (
                    <a
                      href={receipt.explorer}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="text-[11.5px] text-violet-400 hover:text-violet-300"
                    >
                      Inspect the transaction ↗
                    </a>
                  ) : null}
                  <button
                    type="button"
                    onClick={reset}
                    className="text-[11.5px] text-ink-400 underline decoration-dotted hover:text-ink-200"
                  >
                    Try again
                  </button>
                </div>
              </div>
            )
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function Row({
  label,
  value,
  strong,
  tone,
}: {
  label: string;
  value: string;
  strong?: boolean;
  tone?: "rose";
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-[11px] text-ink-400">{label}</span>
      <span
        className={`tnum text-right ${strong ? "text-[13.5px] font-semibold text-ink-50" : "text-[12px]"} ${
          tone === "rose" ? "text-rose-400" : "text-ink-200"
        }`}
      >
        {value}
      </span>
    </div>
  );
}

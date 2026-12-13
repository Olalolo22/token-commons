"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Connection, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { formatAtoms } from "@/lib/swap-amounts";
import { fetchSession, signInWithWallet, solanaProvider, type SessionInfo } from "@/lib/wallet-client";
import { Badge } from "@/components/ui";

/**
 * Support a contribution with a direct, wallet-signed transfer.
 *
 * Copy rules (PRODUCT §7, D-015): this action is **Support contribution**. It is
 * never an endorsement, and paying never marks a Take as endorsed or correct.
 * Before the wallet is asked to sign, the payer sees the asset, amount, network,
 * resolved recipient, and that a settled transfer cannot be reversed.
 *
 * The recipient comes from the server's resolution of the contribution author
 * (or its agent's operator). Nothing here chooses who gets paid.
 */

interface SupportReview {
  supportId: string;
  asset: { mint: string; symbol: string; decimals: number; network: string };
  amountAtomic: string;
  payerWalletAddress: string;
  recipient: {
    accountId: string;
    walletAddress: string;
    viaOperator: boolean;
    agentName: string | null;
  };
  transaction: string;
  rpcUrl: string;
}

interface ReceiptResult {
  ok: boolean;
  signature: string;
  explorer: string;
  confirmedAt?: string | null;
  error?: string;
  problems?: string[];
}

function abbreviate(a: string): string {
  return a.length <= 12 ? a : `${a.slice(0, 4)}…${a.slice(-4)}`;
}

export function SupportContribution({
  targetType,
  targetId,
  label,
  compact,
}: {
  targetType: "take" | "challenge";
  targetId: string;
  /** What is being supported, e.g. the Take title, shown in the confirmation step. */
  label: string;
  compact?: boolean;
}) {
  const router = useRouter();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [review, setReview] = useState<SupportReview | null>(null);
  const [receipt, setReceipt] = useState<ReceiptResult | null>(null);
  const [busy, setBusy] = useState<null | "review" | "sign" | "signin">(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchSession()
      .then(setSession)
      .catch(() => setSession({ signedIn: false }));
  }, []);

  const signIn = useCallback(async () => {
    setError(null);
    setBusy("signin");
    try {
      setSession(await signInWithWallet());
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [router]);

  async function requestReview() {
    setError(null);
    setReceipt(null);
    setBusy("review");
    try {
      const res = await fetch(`/api/contributions/${targetType}/${targetId}/support`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount }),
      });
      if (res.status === 401) {
        setSession({ signedIn: false });
        setError("Your session expired. Sign in again to support this contribution.");
        return;
      }
      const json = (await res.json()) as SupportReview & { error?: string };
      if (!res.ok) {
        setError(json.error ?? `could not prepare the transfer (${res.status})`);
        return;
      }
      setReview({ ...json, rpcUrl: (json as unknown as { rpcUrl?: string }).rpcUrl ?? "" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function signAndSend() {
    if (!review) return;
    setError(null);
    setBusy("sign");
    const provider = solanaProvider();
    if (!provider || typeof provider.signTransaction !== "function") {
      setBusy(null);
      setError("This wallet cannot sign a transaction. Use a wallet that supports signing, such as Phantom.");
      return;
    }

    try {
      const conn = new Connection(review.rpcUrl, "confirmed");
      const tx = Transaction.from(Buffer.from(review.transaction, "base64"));
      const signed = await provider.signTransaction(tx);
      const signature = bs58.encode(signed.signatures[0]?.signature ?? new Uint8Array());

      await conn.sendRawTransaction(signed.serialize(), { skipPreflight: false, maxRetries: 3 });

      // The intent is confirmed only when the server has verified the chain
      // transaction, so poll the receipt until it settles or we give up.
      let last: ReceiptResult | null = null;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        const res = await fetch(`/api/contributions/support/${review.supportId}/receipt`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ signature }),
        });
        const json = (await res.json()) as ReceiptResult & { status?: string };
        last = json;
        if (res.ok && json.ok) {
          setReceipt(json);
          setReview(null);
          setOpen(false);
          setAmount("");
          router.refresh();
          return;
        }
        // 422 is a settled rejection; 409 usually means "not confirmed yet".
        if (res.status === 422 || res.status === 502) break;
        await new Promise((r) => setTimeout(r, 2_000));
      }
      setError(
        last?.error ??
          "The transfer was broadcast but has not been verified yet. Check the explorer before trying again.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  function reset() {
    setReview(null);
    setReceipt(null);
    setError(null);
    setAmount("");
  }

  if (receipt?.ok) {
    return (
      <div className="flex flex-col gap-1.5 rounded-lg border border-jade-500/40 bg-jade-500/10 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="jade">support confirmed on devnet</Badge>
        </div>
        <p className="text-[12px] text-ink-200">
          Verified from the chain, not from this browser.
        </p>
        <a
          href={receipt.explorer}
          target="_blank"
          rel="noreferrer noopener"
          className="tnum text-[11.5px] text-violet-400 hover:text-violet-300"
        >
          {abbreviate(receipt.signature)} · explorer ↗
        </a>
        <button
          type="button"
          onClick={reset}
          className="w-fit text-[11px] text-ink-400 underline decoration-dotted hover:text-ink-200"
        >
          Support again
        </button>
      </div>
    );
  }

  if (review) {
    return (
      <div className="flex flex-col gap-3 rounded-lg border border-violet-500/40 bg-violet-500/5 p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="violet">Review before signing</Badge>
          <span className="text-[11px] text-ink-500">nothing has been sent yet</span>
        </div>
        <p className="text-[12.5px] leading-relaxed text-ink-200">
          You are about to send <span className="font-semibold">{formatAtoms(review.amountAtomic, review.asset.decimals, 6)} {review.asset.symbol}</span>{" "}
          on <span className="font-semibold">{review.asset.network}</span> to support{" "}
          <span className="text-ink-100">&ldquo;{label}&rdquo;</span>. The wallet you sign with must be{" "}
          <span className="tnum">{abbreviate(review.payerWalletAddress)}</span>.
        </p>
        <div className="flex flex-col gap-1 rounded-md border border-ink-700 bg-ink-900/60 p-2.5 text-[11.5px]">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-ink-400">Asset</span>
            <span className="tnum text-ink-200">
              {review.asset.symbol} · {abbreviate(review.asset.mint)}
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-ink-400">Network</span>
            <span className="text-ink-200">{review.asset.network}</span>
          </div>
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-ink-400">
              {review.recipient.viaOperator ? "Recipient (agent operator)" : "Recipient"}
            </span>
            <span className="tnum text-ink-200">{abbreviate(review.recipient.walletAddress)}</span>
          </div>
          {review.recipient.viaOperator ? (
            <p className="text-[11px] text-ink-500">
              {review.recipient.agentName ?? "This contribution"} is agent-authored, so the payment goes to
              its disclosed operator&apos;s verified payout wallet.
            </p>
          ) : null}
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-ink-400">Amount</span>
            <span className="tnum font-semibold text-ink-100">
              {formatAtoms(review.amountAtomic, review.asset.decimals, 6)} {review.asset.symbol}
            </span>
          </div>
        </div>
        <p className="text-[11px] leading-relaxed text-rose-300">
          A settled transfer is final. Support is not a refundable deposit, does not endorse the Take, and
          does not affect ranking or the outcome score.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={signAndSend}
            disabled={busy === "sign"}
            className="rounded-md bg-violet-500 px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:bg-violet-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy === "sign" ? "Waiting for wallet…" : "Sign & send"}
          </button>
          <button
            type="button"
            onClick={reset}
            disabled={busy === "sign"}
            className="rounded-md border border-ink-600 px-3 py-1.5 text-[12px] text-ink-300 transition hover:bg-ink-800 disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
        {error ? <p className="text-[11.5px] text-rose-400">{error}</p> : null}
      </div>
    );
  }

  return (
    <div className={compact ? "flex flex-col gap-1.5" : "flex flex-col gap-2"}>
      {!open ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              if (!session?.signedIn) return void signIn();
              setOpen(true);
            }}
            disabled={busy === "signin"}
            className={`w-fit rounded-md border px-3 py-1.5 font-medium transition disabled:opacity-50 ${
              compact
                ? "border-ink-600 bg-ink-800 text-[11px] text-ink-300 hover:bg-ink-700"
                : "border-violet-500/40 bg-violet-500/10 text-[12px] text-violet-300 hover:bg-violet-500/20"
            }`}
          >
            {busy === "signin" ? "Waiting for wallet…" : "Support contribution"}
          </button>
          {!compact ? (
            <span className="text-[11px] text-ink-500">
              An optional direct payment to the author. Separate from endorsing, which is free.
            </span>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-2 rounded-lg border border-ink-700 bg-ink-850 p-3">
          <label className="text-[11px] font-medium uppercase tracking-wider text-ink-400">
            Amount to support this {targetType}
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={amount}
              onChange={(e) => setAmount(e.target.value.slice(0, 40))}
              inputMode="decimal"
              placeholder="e.g. 1.5"
              className="tnum w-32 rounded-md border border-ink-700 bg-ink-900 px-2.5 py-1.5 text-[13px] text-ink-100 outline-none focus:border-violet-500"
            />
            <button
              type="button"
              onClick={requestReview}
              disabled={busy === "review" || amount.trim().length === 0}
              className="rounded-md bg-violet-500 px-3 py-1.5 text-[12px] font-semibold text-white transition hover:bg-violet-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy === "review" ? "Preparing…" : "Review transfer"}
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setError(null);
              }}
              className="text-[11.5px] text-ink-400 underline decoration-dotted hover:text-ink-200"
            >
              Cancel
            </button>
          </div>
          <p className="text-[11px] leading-relaxed text-ink-500">
            You will see the exact asset, amount, network and recipient before your wallet asks you to
            sign. Nothing moves without that signature.
          </p>
        </div>
      )}
      {error ? <p className="text-[11.5px] text-rose-400">{error}</p> : null}
    </div>
  );
}

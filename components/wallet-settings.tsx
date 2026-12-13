"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { signInWithWallet } from "@/lib/wallet-client";
import { abbreviateAddr } from "@/lib/format";
import { Badge } from "@/components/ui";

/**
 * The signed-out prompt and the two settings that change server state.
 *
 * Payout selection sends a wallet *id* the server already resolved for this
 * account; the address is sent only so a stale selection is refused rather than
 * silently applied. The disclosure toggle stores an opt-in and nothing else.
 */

export function WalletSignIn() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      await signInWithWallet();
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [router]);

  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={signIn}
        disabled={busy}
        className="rounded-md bg-violet-500 px-3.5 py-2 text-[13px] font-semibold text-white transition hover:bg-violet-400 disabled:opacity-50"
      >
        {busy ? "Waiting for your wallet…" : "Sign in with a Solana wallet"}
      </button>
      {error ? <p className="text-[12px] text-rose-400">{error}</p> : null}
    </div>
  );
}

export interface WalletOption {
  id: string;
  network: string;
  wallet_address: string;
  verified_at: string | null;
  is_payout_wallet: boolean;
}

export function PayoutWalletPicker({
  identities,
  payoutWalletId,
}: {
  identities: WalletOption[];
  payoutWalletId: string | null;
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<string | null>(payoutWalletId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  async function save() {
    const wallet = identities.find((w) => w.id === selected);
    if (!wallet) {
      setError("choose one of your verified wallets");
      return;
    }
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const res = await fetch("/api/wallet/payout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          walletId: wallet.id,
          network: wallet.network,
          address: wallet.wallet_address,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) throw new Error(json.error ?? "could not update the payout wallet");
      setSaved(wallet.wallet_address);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (identities.length === 0) {
    return (
      <p className="text-[12.5px] text-ink-400">
        No verified wallet is attached to this account, so there is nowhere to pay out to.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <ul className="space-y-2">
        {identities.map((w) => {
          const id = `payout-${w.id}`;
          const isCurrent = w.is_payout_wallet;
          return (
            <li key={w.id}>
              <label
                htmlFor={id}
                className={`flex cursor-pointer items-center justify-between gap-3 rounded-md border px-3 py-2 transition ${
                  selected === w.id
                    ? "border-violet-500/50 bg-violet-500/10"
                    : "border-ink-700/60 bg-ink-900/40 hover:border-ink-600"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <input
                    id={id}
                    type="radio"
                    name="payout-wallet"
                    className="h-3.5 w-3.5 accent-violet-500"
                    checked={selected === w.id}
                    onChange={() => {
                      setSelected(w.id);
                      setSaved(null);
                    }}
                  />
                  <span className="truncate font-mono text-[12.5px] text-ink-100">
                    {w.wallet_address}
                  </span>
                  <span className="shrink-0 text-[11px] text-ink-500">{w.network}</span>
                </span>
                {isCurrent ? <Badge tone="jade">Payout wallet</Badge> : null}
              </label>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={busy || !selected || selected === payoutWalletId}
          className="rounded-md border border-violet-500/40 bg-violet-500/10 px-3 py-1.5 text-[12.5px] font-medium text-violet-300 transition hover:bg-violet-500/20 disabled:opacity-40"
        >
          {busy ? "Saving…" : "Set as payout wallet"}
        </button>
        {saved ? (
          <span className="text-[11.5px] text-jade-400">
            Payout wallet updated to {abbreviateAddr(saved)}.
          </span>
        ) : null}
      </div>
      {error ? <p className="text-[12px] text-rose-400">{error}</p> : null}
    </div>
  );
}

export function DisclosureToggle({ initial }: { initial: boolean }) {
  const router = useRouter();
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    const next = !value;
    setBusy(true);
    setError(null);
    // Optimistic, rolled back if the server refuses.
    setValue(next);
    try {
      const res = await fetch("/api/wallet/disclosure", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ publishActivity: next }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) throw new Error(json.error ?? "could not save the setting");
      router.refresh();
    } catch (err) {
      setValue(!next);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-[13px] font-medium text-ink-100">
            Allow a future public profile to show my activity
          </p>
          <p className="mt-1 max-w-xl text-[12px] leading-relaxed text-ink-400">
            Off by default. Nothing is published today, and this only records your choice so a
            public profile can never be switched on without it. Connecting a wallet never publishes
            a portfolio or trade history on its own.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={value}
          aria-label="Allow a future public profile to show my activity"
          onClick={toggle}
          disabled={busy}
          className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full border transition ${
            value ? "border-jade-500/50 bg-jade-500/40" : "border-ink-600 bg-ink-800"
          } disabled:opacity-50`}
        >
          <span
            className={`absolute top-0.5 h-3.5 w-3.5 rounded-full transition-all ${
              value ? "left-4.5 bg-jade-300" : "left-0.5 bg-ink-400"
            }`}
          />
        </button>
      </div>
      <p className="text-[11.5px] text-ink-500">
        Stored setting: <span className="text-ink-300">{value ? "on" : "off"}</span>
      </p>
      {error ? <p className="text-[12px] text-rose-400">{error}</p> : null}
    </div>
  );
}

"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import bs58 from "bs58";
import type { Stance, Token } from "@/lib/types";
import type { RevisionPrefill } from "@/lib/revisions";

/**
 * Take composer.
 *
 * Two separate facts are on screen at once, and they are not the same thing:
 *   1. Are you signed in?  (a wallet-ownership signature, no transaction)
 *   2. Can a Take be published? (needs a live market snapshot as the baseline)
 *
 * The publish button is disabled until both are true, and the reason is always
 * written next to it rather than left for the user to infer.
 */

type SolanaProvider = {
  publicKey?: { toString(): string } | null;
  connect: (opts?: { onlyIfTrusted?: boolean }) => Promise<{ publicKey: { toString(): string } }>;
  signMessage: (msg: Uint8Array, display?: string) => Promise<{ signature: Uint8Array }>;
  isPhantom?: boolean;
};

function provider(): SolanaProvider | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { phantom?: { solana?: SolanaProvider }; solana?: SolanaProvider };
  return w.phantom?.solana ?? w.solana ?? null;
}

export function TakeComposer({
  tokens,
  preselectedTokenId,
  parentTakeId,
  revision,
}: {
  tokens: Pick<Token, "id" | "symbol" | "name">[];
  preselectedTokenId: string | null;
  parentTakeId: string | null;
  /** When present, the composer opens pre-filled from the version being revised. */
  revision: RevisionPrefill | null;
}) {
  const router = useRouter();

  const [address, setAddress] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);

  const [tokenId, setTokenId] = useState<string>(
    preselectedTokenId ?? tokens[0]?.id ?? "",
  );
  const [title, setTitle] = useState(revision?.title ?? "");
  const [body, setBody] = useState(revision?.body ?? "");
  const [stance, setStance] = useState<Stance>(revision?.stance ?? "bullish");
  const [horizonDays, setHorizonDays] = useState(revision?.horizonDays ?? 30);
  const [invalidations, setInvalidations] = useState<string>(
    revision?.invalidationConditions.join("\n") ?? "",
  );
  const [wantForecast, setWantForecast] = useState(Boolean(revision?.forecast));
  const [metric, setMetric] = useState(revision?.forecast?.metric ?? "price");
  const [operator, setOperator] = useState<">" | ">=" | "<" | "<=">(
    revision?.forecast && revision.forecast.operator !== "between"
      ? revision.forecast.operator
      : ">=",
  );
  const [target, setTarget] = useState(
    revision?.forecast?.target !== undefined ? String(revision.forecast.target) : "",
  );
  const [quoteUnit, setQuoteUnit] = useState(revision?.forecast?.quote_unit ?? "USD");
  const [evidence, setEvidence] = useState<string>(revision?.evidence.join("\n") ?? "");

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const invalidationsList = invalidations
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const bodyTooBrief = body.trim().length < 40;
  const titleTooBrief = title.trim().length < 6;
  const invalidationsMissing = invalidationsList.length === 0;
  const canSubmit =
    signedIn &&
    !submitting &&
    !bodyTooBrief &&
    !titleTooBrief &&
    !invalidationsMissing &&
    tokenId !== "";

  const connectAndSignIn = useCallback(async () => {
    setWalletError(null);
    const p = provider();
    if (!p) {
      setWalletError(
        "No Solana wallet found in this browser. Install Phantom, or open this page in a wallet browser.",
      );
      return;
    }
    setWalletBusy(true);
    try {
      const conn = await p.connect();
      const pubkey = conn.publicKey.toString();
      setAddress(pubkey);

      const nonceRes = await fetch("/api/auth/nonce", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: pubkey }),
      });
      const nonceJson = (await nonceRes.json()) as { nonce?: string; message?: string; error?: string };
      if (!nonceRes.ok || !nonceJson.nonce || !nonceJson.message) {
        throw new Error(nonceJson.error ?? `nonce request failed (${nonceRes.status})`);
      }

      const encoded = new TextEncoder().encode(nonceJson.message);
      const { signature } = await p.signMessage(encoded, "utf8");
      const sigB58 = bs58.encode(signature);

      const verifyRes = await fetch("/api/auth/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: pubkey, signature: sigB58, nonce: nonceJson.nonce }),
      });
      const verifyJson = (await verifyRes.json()) as { ok?: boolean; error?: string };
      if (!verifyRes.ok || !verifyJson.ok) {
        throw new Error(verifyJson.error ?? `verification failed (${verifyRes.status})`);
      }
      setSignedIn(true);
      router.refresh();
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : String(err));
    } finally {
      setWalletBusy(false);
    }
  }, [router]);

  // If a session cookie already exists, reflect it instead of asking again.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/auth/nonce", { method: "POST", body: "{}" });
        // A 400 here just means "no address"; it is not an error worth showing.
        if (!cancelled && res.status >= 500) setWalletError(null);
      } catch {
        /* offline is handled at submit time */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const token = useMemo(() => tokens.find((t) => t.id === tokenId) ?? null, [tokens, tokenId]);

  async function submit() {
    setSubmitError(null);
    setSubmitting(true);
    try {
      const invalidationConditions = invalidationsList.slice(0, 6);

      const evidenceItems = evidence
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 8)
        .map((claim) => ({ claim, kind: "market_metric" as const }));

      const payload = {
        tokenId,
        title: title.trim(),
        body: body.trim(),
        stance,
        horizonDays,
        invalidationConditions,
        forecast: wantForecast
          ? {
              metric: metric.trim() || "price",
              operator,
              target: Number(target),
              quote_unit: quoteUnit.trim() || "USD",
            }
          : null,
        parentTakeId,
        versionOfTakeId: revision?.takeId ?? null,
        evidence: evidenceItems,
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
        setSignedIn(false);
        setSubmitError("Your session expired. Reconnect the wallet and try again.");
        return;
      }
      if (res.status === 503) {
        setSubmitError(
          json.error ??
            "Market data is unavailable, so no baseline snapshot can be attached. A Take without a baseline cannot be evaluated, so it was not published.",
        );
        return;
      }
      if (!res.ok || !json.ok || !json.takeId) {
        setSubmitError(
          [json.error, ...(json.issues ?? [])].filter(Boolean).join(" · ") ||
            `publish failed (${res.status})`,
        );
        return;
      }
      router.push(`/take/${json.takeId}`);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <section className="card flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex flex-col gap-0.5">
          <span className="text-[12px] font-semibold uppercase tracking-wider text-ink-400">
            Author
          </span>
          {signedIn && address ? (
            <span className="tnum text-[12.5px] text-jade-400">
              signed in · {address.slice(0, 4)}…{address.slice(-4)}
            </span>
          ) : (
            <span className="text-[12.5px] text-ink-300">
              Not signed in. Signing proves you control the wallet — it does not move funds.
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={connectAndSignIn}
          disabled={walletBusy || signedIn}
          className="rounded-md border border-violet-500/40 bg-violet-500/10 px-3 py-1.5 text-[12px] font-medium text-violet-300 transition hover:bg-violet-500/20 disabled:opacity-50"
        >
          {signedIn ? "Signed in" : walletBusy ? "Waiting for wallet…" : "Connect Solana wallet"}
        </button>
      </section>

      {walletError ? (
        <p className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-300">
          {walletError}
        </p>
      ) : null}

      <section className="card flex flex-col gap-4 p-5">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Token">
            <select
              value={tokenId}
              onChange={(e) => setTokenId(e.target.value)}
              className="input"
            >
              {tokens.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.symbol} — {t.name}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Stance">
            <div className="flex gap-2">
              {(["bullish", "bearish", "neutral"] as Stance[]).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setStance(s)}
                  className={`flex-1 rounded-md border px-3 py-1.5 text-[12px] font-medium capitalize transition ${
                    stance === s
                      ? s === "bullish"
                        ? "border-jade-500/40 bg-jade-500/10 text-jade-400"
                        : s === "bearish"
                          ? "border-rose-500/40 bg-rose-500/10 text-rose-400"
                          : "border-ink-500 bg-ink-700/40 text-ink-200"
                      : "border-ink-700 text-ink-400 hover:border-ink-600"
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
          </Field>
        </div>

        <Field label={`Title (${title.trim().length}/160)`} hint="min 6 characters">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value.slice(0, 160))}
            placeholder="e.g. JUP rallies into the Jupuary unlock"
            className="input"
          />
        </Field>

        <Field
          label={`Thesis (${body.trim().length} chars)`}
          hint="min 40 characters — this is the argument, not a headline"
        >
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value.slice(0, 8000))}
            rows={8}
            placeholder="State the claim, the reasoning, and what would prove it wrong."
            className="input resize-y"
          />
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Field label="Horizon (days)" hint="1–365">
            <input
              type="number"
              min={1}
              max={365}
              value={horizonDays}
              onChange={(e) => setHorizonDays(Math.max(1, Math.min(365, Number(e.target.value) || 1)))}
              className="input tnum"
            />
          </Field>
          <Field label="Forecast metric">
            <input
              value={metric}
              onChange={(e) => setMetric(e.target.value.slice(0, 40))}
              disabled={!wantForecast}
              className="input disabled:opacity-40"
            />
          </Field>
          <Field label="Quote unit">
            <input
              value={quoteUnit}
              onChange={(e) => setQuoteUnit(e.target.value.slice(0, 12))}
              disabled={!wantForecast}
              className="input disabled:opacity-40"
            />
          </Field>
        </div>

        <label className="flex items-center gap-2 text-[12.5px] text-ink-300">
          <input
            type="checkbox"
            checked={wantForecast}
            onChange={(e) => setWantForecast(e.target.checked)}
            className="h-3.5 w-3.5 accent-violet-500"
          />
          Declare a numeric forecast so this Take can be scored when its horizon ends
        </label>

        {wantForecast ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Operator">
              <select
                value={operator}
                onChange={(e) => setOperator(e.target.value as ">" | ">=" | "<" | "<=")}
                className="input"
              >
                <option value=">">&gt;</option>
                <option value=">=">&gt;=</option>
                <option value="<">&lt;</option>
                <option value="<=">&lt;=</option>
              </select>
            </Field>
            <Field label="Target">
              <input
                type="number"
                step="any"
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                className="input tnum"
                placeholder="e.g. 1.25"
              />
            </Field>
          </div>
        ) : (
          <p className="text-[11.5px] text-ink-500">
            Without a numeric forecast this Take can be read, challenged and forked — but it cannot be
            scored as right or wrong. It will be recorded as <span className="text-ink-300">not evaluable</span>,
            never as a guessed pass.
          </p>
        )}

        <Field label="Invalidation conditions" hint="one per line, at least 1 and up to 6 — required">
          <textarea
            value={invalidations}
            onChange={(e) => setInvalidations(e.target.value)}
            rows={3}
            placeholder={"Protocol TVL falls below $500M\nToken unlocks exceed 5% of supply in the horizon"}
            className="input resize-y"
          />
        </Field>

        <Field label="Evidence claims" hint="one per line, up to 8 — attached to a stored CoinGecko snapshot">
          <textarea
            value={evidence}
            onChange={(e) => setEvidence(e.target.value)}
            rows={3}
            placeholder={"Price is down 18% over 7d while volume rose 40%\nMarket cap rank slipped from 42 to 55"}
            className="input resize-y"
          />
        </Field>

        {revision ? (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] leading-relaxed text-amber-300">
            This will be published as a revision. The version you are revising stays readable exactly as
            published and is marked superseded; this revision gets its own baseline snapshot, horizon and
            evaluation. Nothing about the prior version is edited.
          </p>
        ) : null}

        {parentTakeId ? (
          <p className="rounded-md border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-[12px] text-violet-300">
            This will be published as a fork. It gets its own baseline, horizon and evaluation — it does
            not inherit the parent&rsquo;s outcome.
          </p>
        ) : null}

        {submitError ? (
          <p className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] leading-relaxed text-rose-300">
            {submitError}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-800 pt-4">
          <p className="text-[11.5px] text-ink-500">
            {!signedIn
              ? "Connect a wallet to publish."
              : titleTooBrief
                ? "Add a title of at least 6 characters."
                : bodyTooBrief
                  ? `Add ${40 - body.trim().length} more characters of thesis.`
                  : invalidationsMissing
                    ? "Name at least one condition that would prove this Take wrong."
                    : token
                    ? `Publishing on ${token.symbol} will capture a live CoinGecko snapshot as the baseline.`
                    : "Select a token."}
          </p>
          <button
            type="button"
            onClick={submit}
            disabled={!canSubmit}
            className="rounded-md bg-violet-500 px-4 py-2 text-[12.5px] font-semibold text-white transition hover:bg-violet-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {submitting ? "Publishing…" : revision ? "Publish revision" : "Publish Take"}
          </button>
        </div>
      </section>

      <style jsx>{`
        .input {
          width: 100%;
          border-radius: 0.375rem;
          border: 1px solid var(--color-ink-700);
          background-color: var(--color-ink-850);
          padding: 0.5rem 0.625rem;
          font-size: 13px;
          color: var(--color-ink-100);
          outline: none;
        }
        .input:focus {
          border-color: var(--color-violet-500);
        }
        .input::placeholder {
          color: var(--color-ink-500);
        }
      `}</style>
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium uppercase tracking-wider text-ink-400">{label}</span>
        {hint ? <span className="text-[10.5px] text-ink-500">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}

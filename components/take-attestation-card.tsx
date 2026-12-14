"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Transaction } from "@solana/web3.js";
import { abbreviateAddr, isoDate } from "@/lib/format";
import { fetchSession, signInWithWallet, solanaProvider } from "@/lib/wallet-client";
import { Badge } from "@/components/ui";
import type { OnChainVerificationOutcome } from "@/lib/attestation";
import type { TakeAttestationRow } from "@/lib/attestation-store";

interface AttestationApiPayload {
  takeId: string;
  schemaVersion: string;
  canonicalJson: string;
  takeIdHash: string;
  contentHash: string;
  network: string;
  programId: string | null;
  pda: string | null;
  pdaExplorerUrl: string | null;
  dbRecord: (TakeAttestationRow & { txExplorerUrl: string | null }) | null;
  verification: OnChainVerificationOutcome;
}

/**
 * Cryptographic & on-chain attestation card for a Take (#20).
 *
 * - Always displays the deterministic SHA-256 content_hash and canonical JSON
 *   so any reader can independently verify the record.
 * - When `TAKE_ATTESTATION_PROGRAM_ID` is configured, lets anyone run a live
 *   on-chain PDA verification and lets the Take author (or agent operator) sign
 *   and broadcast the one-time `attest_take` PDA transaction from their wallet.
 */
export function TakeAttestationCard({
  takeId,
  schemaVersion,
  takeIdHash,
  contentHash,
  canonicalJson,
  network,
  programId,
  pda,
  pdaExplorerUrl,
  initialRecord,
  initialVerification,
  canAttest,
}: {
  takeId: string;
  schemaVersion: string;
  takeIdHash: string;
  contentHash: string;
  canonicalJson: string;
  network: string;
  programId: string | null;
  pda: string | null;
  pdaExplorerUrl: string | null;
  initialRecord: (TakeAttestationRow & { txExplorerUrl: string | null }) | null;
  initialVerification: OnChainVerificationOutcome;
  canAttest: boolean;
}) {
  const router = useRouter();
  const [record, setRecord] = useState(initialRecord);
  const [verification, setVerification] = useState(initialVerification);
  const [showCanonical, setShowCanonical] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [attesting, setAttesting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const isConfirmed = verification.status === "verified" || record?.status === "confirmed";

  async function refreshVerification() {
    setVerifying(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/takes/${encodeURIComponent(takeId)}/attestation`, {
        cache: "no-store",
      });
      const json = (await res.json()) as AttestationApiPayload & { error?: string };
      if (!res.ok) {
        setActionError(json.error ?? `verification failed (${res.status})`);
        return;
      }
      setRecord(json.dbRecord);
      setVerification(json.verification);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "verification failed");
    } finally {
      setVerifying(false);
    }
  }

  async function attestOnChain() {
    setActionError(null);
    setStatusMessage(null);
    setAttesting(true);
    try {
      let session = await fetchSession();
      if (!session.signedIn) {
        session = await signInWithWallet();
      }
      if (!session.signedIn) {
        setActionError("Sign in with your Solana wallet to attest this Take.");
        return;
      }

      const provider = solanaProvider();
      if (!provider?.signTransaction) {
        setActionError(
          "No Solana wallet with transaction signing found. Open this page in Phantom or a wallet browser.",
        );
        return;
      }

      setStatusMessage("Building immutable PDA transaction…");
      const buildRes = await fetch(`/api/takes/${encodeURIComponent(takeId)}/attestation/build`, {
        method: "POST",
      });
      const buildJson = (await buildRes.json()) as {
        ok?: boolean;
        transactionBase64?: string;
        error?: string;
      };
      if (!buildRes.ok || !buildJson.ok || !buildJson.transactionBase64) {
        setActionError(buildJson.error ?? `could not build transaction (${buildRes.status})`);
        return;
      }

      setStatusMessage("Approve the attestation in your wallet (~0.002 SOL rent)…");
      const unsignedTx = Transaction.from(base64ToBytes(buildJson.transactionBase64));
      const signedTx = await provider.signTransaction(unsignedTx);
      const signedBase64 = bytesToBase64(signedTx.serialize());

      setStatusMessage("Broadcasting and awaiting confirmation…");
      const submitRes = await fetch(
        `/api/takes/${encodeURIComponent(takeId)}/attestation/submit`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ signedTransaction: signedBase64 }),
        },
      );
      const submitJson = (await submitRes.json()) as {
        ok?: boolean;
        error?: string;
        signature?: string;
      };
      if (!submitRes.ok || !submitJson.ok) {
        setActionError(submitJson.error ?? `submission failed (${submitRes.status})`);
        await refreshVerification();
        return;
      }

      setStatusMessage("Confirmed on Solana.");
      await refreshVerification();
      router.refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setAttesting(false);
    }
  }

  return (
    <section className="card flex flex-col gap-2.5 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[12px] font-semibold uppercase tracking-wider text-ink-400">
          On-chain attestation
        </h3>
        {verification.status === "verified" ? (
          <Badge tone="jade">verified</Badge>
        ) : verification.status === "mismatch" ? (
          <Badge tone="rose">mismatch</Badge>
        ) : record?.status === "failed" ? (
          <Badge tone="amber">failed write</Badge>
        ) : verification.status === "unconfigured" ? (
          <Badge>pending deploy</Badge>
        ) : (
          <Badge>unattested</Badge>
        )}
      </div>

      <div className="flex flex-col gap-1 text-[11px] text-ink-400">
        <span className="text-[10px] uppercase tracking-wider text-ink-500">
          Content hash ({schemaVersion})
        </span>
        <code
          title={contentHash}
          className="tnum break-all rounded border border-ink-800 bg-ink-950 px-2 py-1 text-[10.5px] text-ink-200"
        >
          {contentHash.slice(0, 16)}…{contentHash.slice(-12)}
        </code>
      </div>

      {verification.status === "verified" && verification.onChain ? (
        <div className="flex flex-col gap-1 rounded-md border border-jade-500/25 bg-jade-500/5 px-2.5 py-2 text-[11px] text-ink-300">
          <span className="font-medium text-jade-400">
            Matches on-chain PDA on {verification.network}
          </span>
          <span className="tnum text-ink-400">
            Clock timestamp: {isoDate(verification.onChain.publishedAtIso)}
          </span>
          <span className="tnum text-ink-400">
            Author wallet: {abbreviateAddr(verification.onChain.author)}
          </span>
        </div>
      ) : null}

      {verification.status === "mismatch" ? (
        <div className="flex flex-col gap-1 rounded-md border border-rose-500/30 bg-rose-500/5 px-2.5 py-2 text-[11px] text-rose-300">
          <span className="font-medium">On-chain verification failed</span>
          <ul className="list-disc pl-4 text-[10.5px]">
            {verification.mismatches.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {verification.status === "unconfigured" ? (
        <p className="text-[11px] leading-relaxed text-ink-500">
          Canonical hash is live and checkable below. Deploy{" "}
          <code className="text-ink-300">programs/take_attestation</code> and set{" "}
          <code className="text-ink-300">TAKE_ATTESTATION_PROGRAM_ID</code> to enable Solana PDA
          anchoring on {network}.
        </p>
      ) : verification.status === "not_attested" ? (
        <p className="text-[11px] leading-relaxed text-ink-500">
          No on-chain PDA exists for this Take yet. One write-once PDA (~0.002 SOL rent) proves
          publication time and content integrity to any stranger.
        </p>
      ) : verification.status === "rpc_error" ? (
        <p className="text-[11px] text-amber-400">
          Could not read chain state: {verification.error ?? "RPC unavailable"}
        </p>
      ) : null}

      {record?.status === "failed" && record.error_message ? (
        <p className="text-[11px] text-amber-400">
          Last attempt failed: {record.error_message}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
        {pda && pdaExplorerUrl ? (
          <a
            href={pdaExplorerUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="tnum text-violet-400 hover:text-violet-300"
          >
            PDA {abbreviateAddr(pda)} ↗
          </a>
        ) : null}
        {record?.tx_signature && record.txExplorerUrl ? (
          <a
            href={record.txExplorerUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="tnum text-violet-400 hover:text-violet-300"
          >
            tx {abbreviateAddr(record.tx_signature)} ↗
          </a>
        ) : null}
        <a
          href={`/api/takes/${encodeURIComponent(takeId)}/attestation`}
          target="_blank"
          rel="noreferrer noopener"
          className="text-ink-400 hover:text-ink-200"
        >
          JSON proof ↗
        </a>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {canAttest && programId && !isConfirmed ? (
          <button
            type="button"
            onClick={() => void attestOnChain()}
            disabled={attesting}
            className="rounded-md bg-violet-500 px-3 py-1.5 text-[11.5px] font-semibold text-white transition hover:bg-violet-400 disabled:opacity-50"
          >
            {attesting
              ? "Attesting…"
              : record?.status === "failed"
                ? "Retry on-chain attestation"
                : "Attest on Solana"}
          </button>
        ) : null}

        {programId ? (
          <button
            type="button"
            onClick={() => void refreshVerification()}
            disabled={verifying}
            className="rounded-md border border-ink-700 bg-ink-900 px-2.5 py-1 text-[11px] text-ink-300 hover:bg-ink-800 disabled:opacity-50"
          >
            {verifying ? "Checking…" : "Verify on-chain"}
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => setShowCanonical((v) => !v)}
          className="text-[11px] text-ink-500 hover:text-ink-300"
        >
          {showCanonical ? "Hide canonical bytes" : "Inspect canonical bytes"}
        </button>
      </div>

      {statusMessage ? <p className="text-[11px] text-ink-300">{statusMessage}</p> : null}
      {actionError ? <p className="text-[11px] text-rose-400">{actionError}</p> : null}

      {showCanonical ? (
        <div className="flex flex-col gap-1.5 rounded-md border border-ink-800 bg-ink-950 p-2.5 text-[10.5px]">
          <div className="tnum text-ink-500">
            take_id sha256: <span className="text-ink-300">{takeIdHash}</span>
          </div>
          <div className="tnum text-ink-500">
            content sha256: <span className="text-ink-300">{contentHash}</span>
          </div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-[10px] text-ink-300">
            {canonicalJson}
          </pre>
        </div>
      ) : null}
    </section>
  );
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

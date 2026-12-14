import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { PublicKey } from "@solana/web3.js";
import { currentAccountId } from "@/lib/session";
import { getTake } from "@/lib/repo";
import { confirmSignature } from "@/lib/devnet-swap";
import {
  TAKE_ATTESTATION_SCHEMA_VERSION,
  attestationConnection,
  attestationExplorerUrl,
  attestationNetwork,
  configuredAttestationProgramId,
  fetchOnChainAttestation,
  inspectSignedAttestationTransaction,
  toHex,
} from "@/lib/attestation";
import {
  beginAttestationAttempt,
  canAccountAttestTake,
  latestVerifiedWalletForAccount,
  markAttestationConfirmed,
  markAttestationFailed,
} from "@/lib/attestation-store";

export const dynamic = "force-dynamic";

const SubmitSchema = z.object({
  signedTransaction: z.string().min(1),
});

/**
 * Broadcast a wallet-signed `attest_take` transaction and record its lifecycle (#20).
 *
 * Pre-broadcast honesty:
 *   1. Validates signatures, fee payer, program id, PDA, and exact instruction
 *      payload before touching the DB or network.
 *   2. Writes a `submitted` row to `take_attestations` BEFORE `sendRawTransaction`.
 *   3. Updates the row to `confirmed` (with slot and chain-Clock `published_at`)
 *      only after `getSignatureStatuses` confirms, or to `failed` with the error
 *      reason so the author can retry cleanly.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ takeId: string }> }) {
  const { takeId } = await ctx.params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  const parsed = SubmitSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "signedTransaction is required" }, { status: 400 });
  }

  const accountId = await currentAccountId();
  if (!accountId) {
    return NextResponse.json({ error: "sign in with a Solana wallet first" }, { status: 401 });
  }

  const programId = configuredAttestationProgramId();
  if (!programId) {
    return NextResponse.json(
      {
        error: "TAKE_ATTESTATION_PROGRAM_ID is not configured on this server",
        code: "attestation_program_unconfigured",
      },
      { status: 503 },
    );
  }

  const take = await getTake(takeId);
  if (!take) {
    return NextResponse.json({ error: "unknown take" }, { status: 404 });
  }

  const allowed = await canAccountAttestTake(take, accountId);
  if (!allowed) {
    return NextResponse.json(
      { error: "only the Take's author (or agent operator) can attest this Take" },
      { status: 403 },
    );
  }

  const walletAddress = await latestVerifiedWalletForAccount(accountId);
  if (!walletAddress) {
    return NextResponse.json(
      { error: "this account has no verified Solana wallet" },
      { status: 403 },
    );
  }

  const inspected = inspectSignedAttestationTransaction({
    signedTransactionBase64: parsed.data.signedTransaction,
    expectedProgramId: programId,
    expectedAuthorWallet: new PublicKey(walletAddress),
    take,
  });
  if (!inspected.ok) {
    return NextResponse.json({ error: inspected.error }, { status: 400 });
  }

  const attempt = await beginAttestationAttempt({
    takeId: take.id,
    network: attestationNetwork(),
    programId: programId.toBase58(),
    pdaAddress: inspected.pda.toBase58(),
    authorWallet: walletAddress,
    authorKind: inspected.args.authorKind,
    takeIdHash: toHex(inspected.args.takeId),
    contentHash: toHex(inspected.args.contentHash),
    schemaVersion: TAKE_ATTESTATION_SCHEMA_VERSION,
  });
  if (!attempt.ok) {
    return NextResponse.json(
      {
        error:
          attempt.code === "already_confirmed"
            ? "this Take is already attested on-chain"
            : "an attestation transaction for this Take is already in flight",
        code: attempt.code,
        record: attempt.record,
      },
      { status: 409 },
    );
  }

  const conn = attestationConnection();
  let signature: string;
  try {
    const raw = Buffer.from(parsed.data.signedTransaction, "base64");
    signature = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "broadcast failed";
    await markAttestationFailed({ id: attempt.record.id, errorMessage: message });
    return NextResponse.json(
      {
        ok: false,
        error: message,
        attestationId: attempt.record.id,
        recorded: true,
        retryable: true,
      },
      { status: 502 },
    );
  }

  const confirmation = await confirmSignature(conn, signature);
  if (!confirmation.confirmed) {
    const message = confirmation.error ?? "transaction did not confirm in time";
    await markAttestationFailed({
      id: attempt.record.id,
      txSignature: signature,
      errorMessage: message,
    });
    return NextResponse.json(
      {
        ok: false,
        signature,
        slot: confirmation.slot,
        error: message,
        explorer: attestationExplorerUrl("tx", signature),
        retryable: true,
      },
      { status: 502 },
    );
  }

  let publishedAtIso: string | null = null;
  try {
    const fetched = await fetchOnChainAttestation(conn, take.id, programId);
    if (fetched.exists) {
      publishedAtIso = new Date(fetched.account.publishedAt * 1000).toISOString();
    }
  } catch {
    /* confirmation succeeded; leave publishedAtIso null if follow-up read timed out */
  }

  await markAttestationConfirmed({
    id: attempt.record.id,
    txSignature: signature,
    slot: confirmation.slot ?? null,
    publishedAtIso,
  });

  return NextResponse.json({
    ok: true,
    signature,
    slot: confirmation.slot,
    pda: inspected.pda.toBase58(),
    publishedAtIso,
    explorer: attestationExplorerUrl("tx", signature),
    pdaExplorer: attestationExplorerUrl("address", inspected.pda.toBase58()),
  });
}

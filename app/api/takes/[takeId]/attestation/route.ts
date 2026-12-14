import { NextRequest, NextResponse } from "next/server";
import { getTake } from "@/lib/repo";
import {
  TAKE_ATTESTATION_SCHEMA_VERSION,
  attestationExplorerUrl,
  attestationNetwork,
  buildAttestTakeArgs,
  configuredAttestationProgramId,
  deriveTakeAttestationPda,
  toHex,
  verifyTakeOnChain,
} from "@/lib/attestation";
import {
  getTakeAttestation,
  listVerifiedWalletsForTakeAuthor,
} from "@/lib/attestation-store";

export const dynamic = "force-dynamic";

/**
 * Public Take attestation & independent verification endpoint (#20).
 *
 * Returns the canonical Take payload (`token-commons.take.v1`), its exact
 * UTF-8 canonical JSON string, SHA-256 `take_id` and `content_hash` digests,
 * derived PDA address, stored submission record, and live on-chain verification
 * result so any third party can independently verify that a Take has not been
 * modified since publication.
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ takeId: string }> }) {
  const { takeId } = await ctx.params;
  const take = await getTake(takeId);
  if (!take) {
    return NextResponse.json({ error: "unknown take" }, { status: 404 });
  }

  const { canonical, canonicalJsonText, args } = buildAttestTakeArgs(take);
  const programId = configuredAttestationProgramId();
  const [dbRecord, expectedAuthorWallets] = await Promise.all([
    getTakeAttestation(take.id),
    listVerifiedWalletsForTakeAuthor(take),
  ]);

  const pda = programId ? deriveTakeAttestationPda(args.takeId, programId)[0].toBase58() : null;
  const verification = await verifyTakeOnChain({
    take,
    programId,
    expectedAuthorWallets,
  });

  return NextResponse.json({
    takeId: take.id,
    schemaVersion: TAKE_ATTESTATION_SCHEMA_VERSION,
    canonicalPayload: canonical,
    canonicalJson: canonicalJsonText,
    takeIdHash: toHex(args.takeId),
    contentHash: toHex(args.contentHash),
    authorKind: args.authorKind,
    parentHash: args.parent ? toHex(args.parent) : null,
    versionOfHash: args.versionOf ? toHex(args.versionOf) : null,
    horizonAtUnixSec: args.horizonAt,
    network: attestationNetwork(),
    programId: programId ? programId.toBase58() : null,
    pda,
    pdaExplorerUrl: pda ? attestationExplorerUrl("address", pda) : null,
    dbRecord: dbRecord
      ? {
          ...dbRecord,
          txExplorerUrl: dbRecord.tx_signature
            ? attestationExplorerUrl("tx", dbRecord.tx_signature)
            : null,
        }
      : null,
    verification,
  });
}

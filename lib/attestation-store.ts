import type { QueryResultRow } from "pg";
import { execute as dbExecute, newId, nowIso, query as dbQuery, queryOne as dbQueryOne } from "./db";
import type { AuthorKindCode } from "./attestation";

/**
 * Persistence helpers for `take_attestations` (#20).
 *
 * Mirrors the pre-broadcast honesty rule used by trades and support:
 *   1. Before calling `sendRawTransaction`, record a `submitted` row.
 *   2. After `getSignatureStatuses` confirms the tx (and the PDA exists on
 *      chain), update to `confirmed` with slot + chain `published_at`.
 *   3. On broadcast or confirmation failure, mark `failed` with `error_message`
 *      so the author can inspect what failed and retry cleanly.
 *   4. Once `confirmed`, duplicate submissions for the same `take_id` are
 *      refused (`already_confirmed`).
 */

export type AttestationRecordStatus = "submitted" | "confirmed" | "failed";

export interface TakeAttestationRow {
  id: string;
  take_id: string;
  network: string;
  program_id: string;
  pda_address: string;
  author_wallet: string;
  author_kind: number;
  take_id_hash: string;
  content_hash: string;
  schema_version: string;
  status: AttestationRecordStatus;
  tx_signature: string | null;
  slot: number | null;
  published_at: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface AttestationStoreDb {
  query: <T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ) => Promise<T[]>;
  queryOne: <T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ) => Promise<T | undefined>;
  execute: (sql: string, params?: unknown[]) => Promise<number>;
}

const defaultStoreDb: AttestationStoreDb = {
  query: dbQuery,
  queryOne: dbQueryOne,
  execute: dbExecute,
};

function normalizeRow(row: QueryResultRow): TakeAttestationRow {
  const toIso = (v: unknown): string | null => {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    return String(v);
  };
  return {
    id: String(row.id),
    take_id: String(row.take_id),
    network: String(row.network),
    program_id: String(row.program_id),
    pda_address: String(row.pda_address),
    author_wallet: String(row.author_wallet),
    author_kind: Number(row.author_kind),
    take_id_hash: String(row.take_id_hash),
    content_hash: String(row.content_hash),
    schema_version: String(row.schema_version),
    status: row.status as AttestationRecordStatus,
    tx_signature: row.tx_signature === null || row.tx_signature === undefined ? null : String(row.tx_signature),
    slot: row.slot === null || row.slot === undefined ? null : Number(row.slot),
    published_at: toIso(row.published_at),
    error_message:
      row.error_message === null || row.error_message === undefined ? null : String(row.error_message),
    created_at: toIso(row.created_at) ?? nowIso(),
    updated_at: toIso(row.updated_at) ?? nowIso(),
  };
}

export async function getTakeAttestation(
  takeId: string,
  db: AttestationStoreDb = defaultStoreDb,
): Promise<TakeAttestationRow | null> {
  const row = await db.queryOne("SELECT * FROM take_attestations WHERE take_id = $1", [takeId]);
  return row ? normalizeRow(row) : null;
}

export interface BeginAttestationInput {
  takeId: string;
  network: string;
  programId: string;
  pdaAddress: string;
  authorWallet: string;
  authorKind: AuthorKindCode;
  takeIdHash: string;
  contentHash: string;
  schemaVersion: string;
}

export type BeginAttestationResult =
  | { ok: true; record: TakeAttestationRow }
  | { ok: false; code: "already_confirmed" | "in_progress"; record: TakeAttestationRow };

/**
 * Record a `submitted` attestation attempt BEFORE broadcasting the transaction.
 *
 * - Refuses if the Take already has a `confirmed` attestation.
 * - Refuses if another attempt is currently `submitted` (in flight).
 * - Replaces a previous `failed` attempt cleanly so the author can retry.
 */
export async function beginAttestationAttempt(
  input: BeginAttestationInput,
  db: AttestationStoreDb = defaultStoreDb,
): Promise<BeginAttestationResult> {
  const existing = await getTakeAttestation(input.takeId, db);
  if (existing) {
    if (existing.status === "confirmed") {
      return { ok: false, code: "already_confirmed", record: existing };
    }
    if (existing.status === "submitted") {
      return { ok: false, code: "in_progress", record: existing };
    }
    // Retry path after a prior failed write.
    const ts = nowIso();
    await db.execute(
      `UPDATE take_attestations
          SET network = $2,
              program_id = $3,
              pda_address = $4,
              author_wallet = $5,
              author_kind = $6,
              take_id_hash = $7,
              content_hash = $8,
              schema_version = $9,
              status = 'submitted',
              tx_signature = NULL,
              slot = NULL,
              published_at = NULL,
              error_message = NULL,
              updated_at = $10
        WHERE id = $1`,
      [
        existing.id,
        input.network,
        input.programId,
        input.pdaAddress,
        input.authorWallet,
        input.authorKind,
        input.takeIdHash,
        input.contentHash,
        input.schemaVersion,
        ts,
      ],
    );
    const updated = await getTakeAttestation(input.takeId, db);
    return { ok: true, record: updated! };
  }

  const id = newId("att");
  const ts = nowIso();
  await db.execute(
    `INSERT INTO take_attestations
       (id, take_id, network, program_id, pda_address, author_wallet, author_kind,
        take_id_hash, content_hash, schema_version, status, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'submitted',$11,$12)`,
    [
      id,
      input.takeId,
      input.network,
      input.programId,
      input.pdaAddress,
      input.authorWallet,
      input.authorKind,
      input.takeIdHash,
      input.contentHash,
      input.schemaVersion,
      ts,
      ts,
    ],
  );
  const created = await getTakeAttestation(input.takeId, db);
  return { ok: true, record: created! };
}

export async function markAttestationConfirmed(
  input: {
    id: string;
    txSignature: string;
    slot: number | null;
    publishedAtIso: string | null;
  },
  db: AttestationStoreDb = defaultStoreDb,
): Promise<void> {
  await db.execute(
    `UPDATE take_attestations
        SET status = 'confirmed',
            tx_signature = $2,
            slot = $3,
            published_at = $4,
            error_message = NULL,
            updated_at = $5
      WHERE id = $1`,
    [input.id, input.txSignature, input.slot, input.publishedAtIso, nowIso()],
  );
}

export async function markAttestationFailed(
  input: {
    id: string;
    txSignature?: string | null;
    errorMessage: string;
  },
  db: AttestationStoreDb = defaultStoreDb,
): Promise<void> {
  await db.execute(
    `UPDATE take_attestations
        SET status = 'failed',
            tx_signature = COALESCE($2, tx_signature),
            error_message = $3,
            updated_at = $4
      WHERE id = $1`,
    [input.id, input.txSignature ?? null, input.errorMessage.slice(0, 500), nowIso()],
  );
}

/**
 * Determine whether `accountId` is authorized to attest `take` (human Take's
 * author or agent Take's disclosed operator).
 */
export async function canAccountAttestTake(
  take: { author_type: "human" | "agent"; author_id: string },
  accountId: string,
  db: AttestationStoreDb = defaultStoreDb,
): Promise<boolean> {
  if (take.author_type === "human") return take.author_id === accountId;
  const agent = await db.queryOne<{ operator_account_id: string | null }>(
    "SELECT operator_account_id FROM agents WHERE id = $1",
    [take.author_id],
  );
  return Boolean(agent?.operator_account_id && agent.operator_account_id === accountId);
}

/**
 * Verified Solana wallet addresses belonging to the account responsible for `take`
 * (the human author's account, or the agent's disclosed operator account).
 */
export async function listVerifiedWalletsForTakeAuthor(
  take: { author_type: "human" | "agent"; author_id: string },
  db: AttestationStoreDb = defaultStoreDb,
): Promise<string[]> {
  let ownerAccountId: string | null = null;
  if (take.author_type === "human") {
    ownerAccountId = take.author_id;
  } else {
    const agent = await db.queryOne<{ operator_account_id: string | null }>(
      "SELECT operator_account_id FROM agents WHERE id = $1",
      [take.author_id],
    );
    ownerAccountId = agent?.operator_account_id ?? null;
  }
  if (!ownerAccountId) return [];

  const rows = await db.query<{ wallet_address: string }>(
    "SELECT wallet_address FROM wallet_identities WHERE account_id = $1 ORDER BY verified_at DESC",
    [ownerAccountId],
  );
  return rows.map((r) => r.wallet_address);
}

/** Most recently verified wallet for an authenticated account. */
export async function latestVerifiedWalletForAccount(
  accountId: string,
  db: AttestationStoreDb = defaultStoreDb,
): Promise<string | null> {
  const row = await db.queryOne<{ wallet_address: string }>(
    "SELECT wallet_address FROM wallet_identities WHERE account_id = $1 ORDER BY verified_at DESC LIMIT 1",
    [accountId],
  );
  return row?.wallet_address ?? null;
}

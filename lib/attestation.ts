import { createHash } from "node:crypto";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { DEVNET_RPC } from "./devnet-swap";
import { parseForecast, parseInvalidations, type AuthorType, type ForecastSpec, type HorizonType, type Stance } from "./types";

/**
 * On-chain Take attestation canonicalisation, hashing, Anchor codec, and
 * independent verifier (PRODUCT §4, ARCHITECTURE §8, D-001, #20).
 *
 * The whole risk in on-chain attestation is content-hash canonicalisation:
 * server and verifier must produce byte-identical bytes for the same Take,
 * regardless of Postgres `jsonb` key ordering, ISO-8601 timestamp formatting,
 * line-ending differences, or mutable columns (status, endorsements, counts).
 *
 * Every pure function here is deterministic and testable with zero RPC calls.
 */

export const TAKE_ATTESTATION_SCHEMA_VERSION = "token-commons.take.v1" as const;
export const TAKE_ATTESTATION_SEED = "take" as const;

/**
 * Fixed Anchor account allocation size:
 *   8 (discriminator) + 32 (take_id) + 32 (author) + 1 (author_kind)
 *   + 32 (content_hash) + 33 (Option<[u8; 32]> parent)
 *   + 33 (Option<[u8; 32]> version_of) + 8 (horizon_at)
 *   + 8 (published_at) + 1 (bump) = 188 bytes.
 */
export const TAKE_ATTESTATION_ACCOUNT_SPACE = 188;

export const AUTHOR_KIND_HUMAN = 0 as const;
export const AUTHOR_KIND_AGENT = 1 as const;
export type AuthorKindCode = typeof AUTHOR_KIND_HUMAN | typeof AUTHOR_KIND_AGENT;

export function anchorDiscriminator(namespace: "global" | "account", name: string): Uint8Array {
  return Uint8Array.from(
    createHash("sha256").update(`${namespace}:${name}`, "utf8").digest().subarray(0, 8),
  );
}

/** 8-byte Anchor instruction discriminator for `attest_take`. */
export const ATTEST_TAKE_DISCRIMINATOR = anchorDiscriminator("global", "attest_take");

/** 8-byte Anchor account discriminator for `TakeAttestation`. */
export const TAKE_ATTESTATION_ACCOUNT_DISCRIMINATOR = anchorDiscriminator(
  "account",
  "TakeAttestation",
);

/* ----------------------------------------------------------- canonical JSON */

/**
 * RFC 8785 / JCS-style deterministic JSON serializer.
 *
 * - Object keys are sorted lexicographically by UTF-16 code units (ASCII keys
 *   here, identical to UTF-8 byte order).
 * - Undefined object properties are omitted; explicit `null` is preserved.
 * - `-0` is normalized to `0`; `NaN` and `Infinity` are refused because JSON
 *   cannot faithfully represent them.
 * - No insignificant whitespace is emitted.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "string") return JSON.stringify(value);
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`canonicalJson cannot serialize non-finite number: ${String(value)}`);
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  throw new Error(`canonicalJson cannot serialize type: ${t}`);
}

function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Convert an ISO-8601 timestamp or Unix-seconds number into whole Unix seconds. */
export function toUnixSeconds(input: string | number | Date): number {
  let ms: number;
  if (typeof input === "number") {
    if (!Number.isFinite(input)) throw new Error("horizon_at timestamp is not finite");
    return Math.floor(input);
  } else if (input instanceof Date) {
    ms = input.getTime();
  } else {
    ms = Date.parse(input);
  }
  if (!Number.isFinite(ms)) {
    throw new Error(`invalid timestamp for attestation: ${String(input)}`);
  }
  return Math.floor(ms / 1000);
}

/* --------------------------------------------------- canonical Take payload */

export interface CanonicalForecastV1 {
  metric: string;
  operator: ForecastSpec["operator"];
  quoteUnit: string;
  target: number | null;
  targetHigh: number | null;
  targetLow: number | null;
}

export interface CanonicalTakePayloadV1 {
  schemaVersion: typeof TAKE_ATTESTATION_SCHEMA_VERSION;
  takeId: string;
  tokenNetwork: string;
  tokenAddress: string;
  authorType: AuthorType;
  authorId: string;
  title: string;
  body: string;
  stance: Stance;
  horizonType: HorizonType;
  horizonValue: string;
  horizonAtUnixSec: number;
  invalidationConditions: string[];
  forecast: CanonicalForecastV1 | null;
  baselineSnapshotId: string | null;
  parentTakeId: string | null;
  versionOfTakeId: string | null;
}

/** Minimal Take surface needed to build the canonical attestation payload. */
export interface AttestableTakeInput {
  id: string;
  token_network: string;
  token_address: string;
  author_type: AuthorType;
  author_id: string;
  title: string;
  body: string;
  stance: Stance;
  horizon_type: HorizonType;
  horizon_value: string;
  horizon_at: string;
  invalidation_conditions_json: unknown;
  forecast_spec_json: unknown;
  baseline_snapshot_id: string | null;
  parent_take_id: string | null;
  version_of_take_id: string | null;
}

function canonicalForecast(raw: unknown): CanonicalForecastV1 | null {
  const parsed = parseForecast(raw);
  if (!parsed) return null;
  return {
    metric: parsed.metric,
    operator: parsed.operator,
    quoteUnit: parsed.quote_unit,
    target: typeof parsed.target === "number" ? parsed.target : null,
    targetHigh: typeof parsed.target_high === "number" ? parsed.target_high : null,
    targetLow: typeof parsed.target_low === "number" ? parsed.target_low : null,
  };
}

/**
 * Build the canonical immutable payload for a Take.
 *
 * Deliberately excludes mutable metadata (`status`, `endorsement_count`,
 * `challenge_count`, `fork_count`, `author_name`, etc.) so status changes such
 * as `open -> resolved` or `open -> superseded` never invalidate a Take's
 * cryptographic proof of original publication.
 */
export function buildCanonicalTakePayload(take: AttestableTakeInput): CanonicalTakePayloadV1 {
  const takeId = take.id.trim();
  if (!takeId) throw new Error("take id cannot be empty");
  const tokenNetwork = take.token_network.trim();
  const tokenAddress = take.token_address.trim();
  if (!tokenNetwork || !tokenAddress) {
    throw new Error("token network and address are required for attestation");
  }

  const invalidations = parseInvalidations(take.invalidation_conditions_json).map(
    normalizeLineEndings,
  );

  return {
    schemaVersion: TAKE_ATTESTATION_SCHEMA_VERSION,
    takeId,
    tokenNetwork,
    tokenAddress,
    authorType: take.author_type,
    authorId: take.author_id.trim(),
    title: normalizeLineEndings(take.title),
    body: normalizeLineEndings(take.body),
    stance: take.stance,
    horizonType: take.horizon_type,
    horizonValue: take.horizon_value,
    horizonAtUnixSec: toUnixSeconds(take.horizon_at),
    invalidationConditions: invalidations,
    forecast: canonicalForecast(take.forecast_spec_json),
    baselineSnapshotId: take.baseline_snapshot_id ? take.baseline_snapshot_id.trim() : null,
    parentTakeId: take.parent_take_id ? take.parent_take_id.trim() : null,
    versionOfTakeId: take.version_of_take_id ? take.version_of_take_id.trim() : null,
  };
}

export function serializeCanonicalTake(payload: CanonicalTakePayloadV1): Buffer {
  return Buffer.from(canonicalJson(payload), "utf8");
}

export function sha256Bytes(data: Uint8Array | string): Uint8Array {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return Uint8Array.from(createHash("sha256").update(buf).digest());
}

/** `sha256(utf8(canonical_take_id))` — 32 bytes used both as account field and PDA seed. */
export function hashTakeId(takeId: string): Uint8Array {
  const trimmed = takeId.trim();
  if (!trimmed) throw new Error("takeId cannot be empty");
  return sha256Bytes(trimmed);
}

/** `sha256(utf8(canonicalJson(payload)))` — 32-byte commitment to the immutable Take. */
export function hashCanonicalTake(payload: CanonicalTakePayloadV1): Uint8Array {
  return sha256Bytes(serializeCanonicalTake(payload));
}

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function fromHex32(hex: string): Uint8Array {
  const cleaned = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) {
    throw new Error(`expected 64-character hex string, received length ${cleaned.length}`);
  }
  return Uint8Array.from(Buffer.from(cleaned, "hex"));
}

export function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function authorKindCode(authorType: AuthorType): AuthorKindCode {
  return authorType === "agent" ? AUTHOR_KIND_AGENT : AUTHOR_KIND_HUMAN;
}

/* ----------------------------------------------------- PDA & Anchor Borsh */

export function deriveTakeAttestationPda(
  takeIdOrHash: string | Uint8Array,
  programId: PublicKey,
): [PublicKey, number] {
  const takeIdHash =
    typeof takeIdOrHash === "string" ? hashTakeId(takeIdOrHash) : takeIdOrHash;
  if (takeIdHash.length !== 32) {
    throw new Error(`take_id hash must be 32 bytes, got ${takeIdHash.length}`);
  }
  return PublicKey.findProgramAddressSync(
    [Buffer.from(TAKE_ATTESTATION_SEED, "utf8"), Buffer.from(takeIdHash)],
    programId,
  );
}

export interface AttestTakeArgs {
  takeId: Uint8Array;
  authorKind: AuthorKindCode;
  contentHash: Uint8Array;
  parent: Uint8Array | null;
  versionOf: Uint8Array | null;
  horizonAt: number;
}

function assert32Bytes(label: string, bytes: Uint8Array): void {
  if (bytes.length !== 32) {
    throw new Error(`${label} must be 32 bytes, got ${bytes.length}`);
  }
}

function isAllZero32(bytes: Uint8Array): boolean {
  for (let i = 0; i < 32; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function encodeOptionBytes32(opt: Uint8Array | null): Buffer {
  if (opt === null) return Buffer.from([0]);
  assert32Bytes("option<[u8; 32]>", opt);
  return Buffer.concat([Buffer.from([1]), Buffer.from(opt)]);
}

function decodeOptionBytes32(
  buf: Buffer,
  offset: number,
  label: string,
): { value: Uint8Array | null; nextOffset: number } {
  if (offset >= buf.length) {
    throw new Error(`truncated Borsh buffer while reading ${label} tag`);
  }
  const tag = buf[offset];
  if (tag === 0) return { value: null, nextOffset: offset + 1 };
  if (tag === 1) {
    if (offset + 33 > buf.length) {
      throw new Error(`truncated Borsh buffer while reading ${label} bytes`);
    }
    return {
      value: Uint8Array.from(buf.subarray(offset + 1, offset + 33)),
      nextOffset: offset + 33,
    };
  }
  throw new Error(`invalid Borsh Option tag ${tag} for ${label}`);
}

export function validateAttestTakeArgs(args: AttestTakeArgs): void {
  assert32Bytes("takeId", args.takeId);
  assert32Bytes("contentHash", args.contentHash);
  if (isAllZero32(args.takeId)) throw new Error("takeId hash cannot be all zeros");
  if (isAllZero32(args.contentHash)) throw new Error("contentHash cannot be all zeros");
  if (args.authorKind !== AUTHOR_KIND_HUMAN && args.authorKind !== AUTHOR_KIND_AGENT) {
    throw new Error(`invalid authorKind: ${String(args.authorKind)}`);
  }
  if (!Number.isSafeInteger(args.horizonAt) || args.horizonAt <= 0) {
    throw new Error(`horizonAt must be a positive integer Unix timestamp: ${String(args.horizonAt)}`);
  }
  if (args.parent !== null) {
    assert32Bytes("parent", args.parent);
    if (bytesEqual(args.parent, args.takeId)) {
      throw new Error("parent hash cannot equal takeId hash");
    }
  }
  if (args.versionOf !== null) {
    assert32Bytes("versionOf", args.versionOf);
    if (bytesEqual(args.versionOf, args.takeId)) {
      throw new Error("versionOf hash cannot equal takeId hash");
    }
  }
  if (args.parent !== null && args.versionOf !== null) {
    throw new Error("a Take cannot attest both parent (fork) and versionOf (revision)");
  }
}

/**
 * Build canonical `AttestTakeArgs` directly from a Take record.
 */
export function buildAttestTakeArgs(take: AttestableTakeInput): {
  canonical: CanonicalTakePayloadV1;
  canonicalJsonText: string;
  args: AttestTakeArgs;
} {
  const canonical = buildCanonicalTakePayload(take);
  const canonicalJsonText = canonicalJson(canonical);
  const args: AttestTakeArgs = {
    takeId: hashTakeId(canonical.takeId),
    authorKind: authorKindCode(canonical.authorType),
    contentHash: sha256Bytes(canonicalJsonText),
    parent: canonical.parentTakeId ? hashTakeId(canonical.parentTakeId) : null,
    versionOf: canonical.versionOfTakeId ? hashTakeId(canonical.versionOfTakeId) : null,
    horizonAt: canonical.horizonAtUnixSec,
  };
  validateAttestTakeArgs(args);
  return { canonical, canonicalJsonText, args };
}

/**
 * Anchor Borsh encoding of `attest_take(take_id, author_kind, content_hash, parent, version_of, horizon_at)`.
 */
export function encodeAttestTakeData(args: AttestTakeArgs): Buffer {
  validateAttestTakeArgs(args);
  const horizonBuf = Buffer.alloc(8);
  horizonBuf.writeBigInt64LE(BigInt(args.horizonAt), 0);

  return Buffer.concat([
    Buffer.from(ATTEST_TAKE_DISCRIMINATOR),
    Buffer.from(args.takeId),
    Buffer.from([args.authorKind]),
    Buffer.from(args.contentHash),
    encodeOptionBytes32(args.parent),
    encodeOptionBytes32(args.versionOf),
    horizonBuf,
  ]);
}

/** Exact inverse of `encodeAttestTakeData`, used for round-trip tests and submit-time validation. */
export function decodeAttestTakeData(data: Uint8Array): AttestTakeArgs {
  const buf = Buffer.from(data);
  if (buf.length < 8 + 32 + 1 + 32 + 1 + 1 + 8) {
    throw new Error(`attest_take instruction data too short (${buf.length} bytes)`);
  }
  if (!bytesEqual(buf.subarray(0, 8), ATTEST_TAKE_DISCRIMINATOR)) {
    throw new Error("instruction discriminator does not match global:attest_take");
  }
  let offset = 8;
  const takeId = Uint8Array.from(buf.subarray(offset, offset + 32));
  offset += 32;
  const rawKind = buf[offset];
  offset += 1;
  if (rawKind !== AUTHOR_KIND_HUMAN && rawKind !== AUTHOR_KIND_AGENT) {
    throw new Error(`invalid author_kind byte: ${rawKind}`);
  }
  const contentHash = Uint8Array.from(buf.subarray(offset, offset + 32));
  offset += 32;

  const parentRes = decodeOptionBytes32(buf, offset, "parent");
  offset = parentRes.nextOffset;
  const versionRes = decodeOptionBytes32(buf, offset, "version_of");
  offset = versionRes.nextOffset;

  if (offset + 8 > buf.length) {
    throw new Error("truncated Borsh buffer while reading horizon_at");
  }
  const horizonAt = Number(buf.readBigInt64LE(offset));
  offset += 8;
  if (offset !== buf.length) {
    throw new Error(`unexpected trailing bytes in attest_take instruction (${buf.length - offset})`);
  }

  const decoded: AttestTakeArgs = {
    takeId,
    authorKind: rawKind,
    contentHash,
    parent: parentRes.value,
    versionOf: versionRes.value,
    horizonAt,
  };
  validateAttestTakeArgs(decoded);
  return decoded;
}

export function buildAttestTakeInstruction(input: {
  programId: PublicKey;
  author: PublicKey;
  args: AttestTakeArgs;
}): { instruction: TransactionInstruction; pda: PublicKey; bump: number } {
  const [pda, bump] = deriveTakeAttestationPda(input.args.takeId, input.programId);
  const data = encodeAttestTakeData(input.args);
  const instruction = new TransactionInstruction({
    programId: input.programId,
    keys: [
      { pubkey: pda, isSigner: false, isWritable: true },
      { pubkey: input.author, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
  return { instruction, pda, bump };
}

/* ------------------------------------------- TakeAttestation account codec */

export interface OnChainTakeAttestation {
  takeId: Uint8Array;
  author: PublicKey;
  authorKind: AuthorKindCode;
  contentHash: Uint8Array;
  parent: Uint8Array | null;
  versionOf: Uint8Array | null;
  horizonAt: number;
  publishedAt: number;
  bump: number;
}

/**
 * Anchor Borsh encoding for a `TakeAttestation` account (optionally zero-padded
 * to `TAKE_ATTESTATION_ACCOUNT_SPACE = 188` bytes to mirror real Solana account data).
 */
export function encodeTakeAttestationAccount(
  record: OnChainTakeAttestation,
  padToFixedSpace = false,
): Buffer {
  assert32Bytes("takeId", record.takeId);
  assert32Bytes("contentHash", record.contentHash);
  if (record.authorKind !== AUTHOR_KIND_HUMAN && record.authorKind !== AUTHOR_KIND_AGENT) {
    throw new Error(`invalid authorKind: ${String(record.authorKind)}`);
  }

  const horizonBuf = Buffer.alloc(8);
  horizonBuf.writeBigInt64LE(BigInt(record.horizonAt), 0);
  const publishedBuf = Buffer.alloc(8);
  publishedBuf.writeBigInt64LE(BigInt(record.publishedAt), 0);

  const raw = Buffer.concat([
    Buffer.from(TAKE_ATTESTATION_ACCOUNT_DISCRIMINATOR),
    Buffer.from(record.takeId),
    record.author.toBuffer(),
    Buffer.from([record.authorKind]),
    Buffer.from(record.contentHash),
    encodeOptionBytes32(record.parent),
    encodeOptionBytes32(record.versionOf),
    horizonBuf,
    publishedBuf,
    Buffer.from([record.bump & 0xff]),
  ]);

  if (!padToFixedSpace) return raw;
  if (raw.length > TAKE_ATTESTATION_ACCOUNT_SPACE) {
    throw new Error(`encoded TakeAttestation exceeds ${TAKE_ATTESTATION_ACCOUNT_SPACE} bytes`);
  }
  const padded = Buffer.alloc(TAKE_ATTESTATION_ACCOUNT_SPACE);
  raw.copy(padded);
  return padded;
}

/**
 * Decode an on-chain `TakeAttestation` PDA account buffer.
 *
 * Accepts both tightly packed Borsh bytes and fixed-space (188-byte) zero-padded
 * Solana account data allocated via `#[account(init, space = TakeAttestation::SPACE, ...)]`.
 */
export function decodeTakeAttestationAccount(data: Uint8Array): OnChainTakeAttestation {
  const buf = Buffer.from(data);
  const minLen = 8 + 32 + 32 + 1 + 32 + 1 + 1 + 8 + 8 + 1;
  if (buf.length < minLen) {
    throw new Error(`TakeAttestation account buffer too short (${buf.length} bytes)`);
  }
  if (!bytesEqual(buf.subarray(0, 8), TAKE_ATTESTATION_ACCOUNT_DISCRIMINATOR)) {
    throw new Error("account discriminator does not match account:TakeAttestation");
  }

  let offset = 8;
  const takeId = Uint8Array.from(buf.subarray(offset, offset + 32));
  offset += 32;
  const author = new PublicKey(buf.subarray(offset, offset + 32));
  offset += 32;
  const rawKind = buf[offset];
  offset += 1;
  if (rawKind !== AUTHOR_KIND_HUMAN && rawKind !== AUTHOR_KIND_AGENT) {
    throw new Error(`invalid author_kind byte in TakeAttestation account: ${rawKind}`);
  }
  const contentHash = Uint8Array.from(buf.subarray(offset, offset + 32));
  offset += 32;

  const parentRes = decodeOptionBytes32(buf, offset, "parent");
  offset = parentRes.nextOffset;
  const versionRes = decodeOptionBytes32(buf, offset, "version_of");
  offset = versionRes.nextOffset;

  if (offset + 17 > buf.length) {
    throw new Error("truncated Borsh buffer while reading timestamps and bump");
  }
  const horizonAt = Number(buf.readBigInt64LE(offset));
  offset += 8;
  const publishedAt = Number(buf.readBigInt64LE(offset));
  offset += 8;
  const bump = buf[offset];
  offset += 1;

  // Any remaining bytes in a fixed-space Anchor account must be zero padding.
  for (let i = offset; i < buf.length; i++) {
    if (buf[i] !== 0) {
      throw new Error(`unexpected non-zero trailing byte at offset ${i} in TakeAttestation account`);
    }
  }

  return {
    takeId,
    author,
    authorKind: rawKind,
    contentHash,
    parent: parentRes.value,
    versionOf: versionRes.value,
    horizonAt,
    publishedAt,
    bump,
  };
}

/* ----------------------------------------------------- independent verifier */

export interface SerializedOnChainAttestation {
  pda: string;
  takeIdHash: string;
  author: string;
  authorKind: AuthorKindCode;
  contentHash: string;
  parentHash: string | null;
  versionOfHash: string | null;
  horizonAtUnixSec: number;
  publishedAtUnixSec: number;
  publishedAtIso: string;
  bump: number;
}

export function serializeOnChainAttestation(
  pda: PublicKey,
  account: OnChainTakeAttestation,
): SerializedOnChainAttestation {
  return {
    pda: pda.toBase58(),
    takeIdHash: toHex(account.takeId),
    author: account.author.toBase58(),
    authorKind: account.authorKind,
    contentHash: toHex(account.contentHash),
    parentHash: account.parent ? toHex(account.parent) : null,
    versionOfHash: account.versionOf ? toHex(account.versionOf) : null,
    horizonAtUnixSec: account.horizonAt,
    publishedAtUnixSec: account.publishedAt,
    publishedAtIso: new Date(account.publishedAt * 1000).toISOString(),
    bump: account.bump,
  };
}

export interface AttestationFieldComparison {
  valid: boolean;
  mismatches: string[];
  computed: {
    takeIdHash: string;
    contentHash: string;
    authorKind: AuthorKindCode;
    parentHash: string | null;
    versionOfHash: string | null;
    horizonAtUnixSec: number;
  };
}

/**
 * Independently verify a decoded on-chain `TakeAttestation` against a Take record.
 *
 * Any mismatch — even a single character changed in title/body/invalidations,
 * a swapped lineage link, or an unexpected signer wallet — surfaces explicitly
 * in `mismatches` and sets `valid = false`.
 */
export function verifyAttestationAgainstTake(input: {
  take: AttestableTakeInput;
  onChain: OnChainTakeAttestation;
  expectedAuthorWallets?: string[];
  expectedPda?: PublicKey;
  programId?: PublicKey;
}): AttestationFieldComparison {
  const { args } = buildAttestTakeArgs(input.take);
  const mismatches: string[] = [];

  if (!bytesEqual(input.onChain.takeId, args.takeId)) {
    mismatches.push("on-chain take_id hash does not match this Take id");
  }
  if (!bytesEqual(input.onChain.contentHash, args.contentHash)) {
    mismatches.push("on-chain content_hash does not match recomputed canonical Take payload");
  }
  if (input.onChain.authorKind !== args.authorKind) {
    mismatches.push(
      `on-chain author_kind (${input.onChain.authorKind}) does not match Take author_type (${input.take.author_type})`,
    );
  }
  if (!bytesEqual(input.onChain.parent, args.parent)) {
    mismatches.push("on-chain parent (fork) hash does not match Take lineage");
  }
  if (!bytesEqual(input.onChain.versionOf, args.versionOf)) {
    mismatches.push("on-chain version_of (revision) hash does not match Take lineage");
  }
  if (input.onChain.horizonAt !== args.horizonAt) {
    mismatches.push(
      `on-chain horizon_at (${input.onChain.horizonAt}) does not match Take horizon (${args.horizonAt})`,
    );
  }
  if (!Number.isSafeInteger(input.onChain.publishedAt) || input.onChain.publishedAt <= 0) {
    mismatches.push("on-chain published_at timestamp is missing or non-positive");
  }
  if (input.expectedAuthorWallets && input.expectedAuthorWallets.length > 0) {
    const onChainAuthor = input.onChain.author.toBase58();
    if (!input.expectedAuthorWallets.includes(onChainAuthor)) {
      mismatches.push(
        `on-chain author wallet (${onChainAuthor}) is not among the Take author's verified wallets`,
      );
    }
  }
  if (input.programId && input.expectedPda) {
    const [derivedPda, derivedBump] = deriveTakeAttestationPda(args.takeId, input.programId);
    if (!derivedPda.equals(input.expectedPda) || input.onChain.bump !== derivedBump) {
      mismatches.push("on-chain PDA address or bump does not match canonical seeds");
    }
  }

  return {
    valid: mismatches.length === 0,
    mismatches,
    computed: {
      takeIdHash: toHex(args.takeId),
      contentHash: toHex(args.contentHash),
      authorKind: args.authorKind,
      parentHash: args.parent ? toHex(args.parent) : null,
      versionOfHash: args.versionOf ? toHex(args.versionOf) : null,
      horizonAtUnixSec: args.horizonAt,
    },
  };
}

/* ----------------------------------------------------- RPC & config helpers */

export function attestationNetwork(): string {
  return process.env.SOLANA_NETWORK ?? "solana-devnet";
}

/**
 * Returns the configured Take attestation Anchor program id, or `null` when
 * the program is not deployed/configured in this environment.
 */
export function configuredAttestationProgramId(): PublicKey | null {
  const raw = process.env.TAKE_ATTESTATION_PROGRAM_ID?.trim();
  if (!raw) return null;
  try {
    return new PublicKey(raw);
  } catch {
    return null;
  }
}

export function attestationConnection(): Connection {
  return new Connection(DEVNET_RPC, "confirmed");
}

export function attestationExplorerUrl(kind: "tx" | "address", value: string): string {
  const net = attestationNetwork();
  const suffix = net.includes("mainnet") ? "" : "?cluster=devnet";
  return `https://explorer.solana.com/${kind}/${value}${suffix}`;
}

export type OnChainVerificationStatus =
  | "verified"
  | "mismatch"
  | "not_attested"
  | "unconfigured"
  | "rpc_error";

export interface OnChainVerificationOutcome {
  status: OnChainVerificationStatus;
  network: string;
  programId: string | null;
  pda: string | null;
  mismatches: string[];
  error: string | null;
  onChain: SerializedOnChainAttestation | null;
}

export async function fetchOnChainAttestation(
  conn: Connection,
  takeId: string,
  programId: PublicKey,
): Promise<{ exists: false; pda: PublicKey } | { exists: true; pda: PublicKey; account: OnChainTakeAttestation }> {
  const [pda] = deriveTakeAttestationPda(takeId, programId);
  const info = await conn.getAccountInfo(pda, "confirmed");
  if (!info) return { exists: false, pda };
  if (!info.owner.equals(programId)) {
    throw new Error(
      `PDA ${pda.toBase58()} is owned by ${info.owner.toBase58()}, not program ${programId.toBase58()}`,
    );
  }
  const account = decodeTakeAttestationAccount(info.data);
  return { exists: true, pda, account };
}

export async function verifyTakeOnChain(input: {
  take: AttestableTakeInput;
  programId?: PublicKey | null;
  conn?: Connection;
  expectedAuthorWallets?: string[];
}): Promise<OnChainVerificationOutcome> {
  const programId = input.programId === undefined ? configuredAttestationProgramId() : input.programId;
  const network = attestationNetwork();
  if (!programId) {
    return {
      status: "unconfigured",
      network,
      programId: null,
      pda: null,
      mismatches: [],
      error: null,
      onChain: null,
    };
  }

  const [pda] = deriveTakeAttestationPda(input.take.id, programId);
  const conn = input.conn ?? attestationConnection();

  try {
    const fetched = await fetchOnChainAttestation(conn, input.take.id, programId);
    if (!fetched.exists) {
      return {
        status: "not_attested",
        network,
        programId: programId.toBase58(),
        pda: pda.toBase58(),
        mismatches: [],
        error: null,
        onChain: null,
      };
    }

    const checked = verifyAttestationAgainstTake({
      take: input.take,
      onChain: fetched.account,
      expectedAuthorWallets: input.expectedAuthorWallets,
      expectedPda: pda,
      programId,
    });

    return {
      status: checked.valid ? "verified" : "mismatch",
      network,
      programId: programId.toBase58(),
      pda: pda.toBase58(),
      mismatches: checked.mismatches,
      error: null,
      onChain: serializeOnChainAttestation(pda, fetched.account),
    };
  } catch (err) {
    return {
      status: "rpc_error",
      network,
      programId: programId.toBase58(),
      pda: pda.toBase58(),
      mismatches: [],
      error: err instanceof Error ? err.message : String(err),
      onChain: null,
    };
  }
}

/**
 * Build an unsigned Solana transaction that invokes `attest_take` for a Take.
 * The caller (browser wallet) must sign it; no server key ever signs.
 */
export async function buildAttestTakeTransaction(input: {
  conn: Connection;
  programId: PublicKey;
  authorWallet: PublicKey;
  take: AttestableTakeInput;
}): Promise<{
  transactionBase64: string;
  blockhash: string;
  lastValidBlockHeight: number;
  pda: PublicKey;
  bump: number;
  canonical: CanonicalTakePayloadV1;
  canonicalJsonText: string;
  args: AttestTakeArgs;
}> {
  const { canonical, canonicalJsonText, args } = buildAttestTakeArgs(input.take);
  const { instruction, pda, bump } = buildAttestTakeInstruction({
    programId: input.programId,
    author: input.authorWallet,
    args,
  });

  const { blockhash, lastValidBlockHeight } = await input.conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: input.authorWallet,
    blockhash,
    lastValidBlockHeight,
  }).add(instruction);

  return {
    transactionBase64: tx
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64"),
    blockhash,
    lastValidBlockHeight,
    pda,
    bump,
    canonical,
    canonicalJsonText,
    args,
  };
}

/**
 * Validate a signed transaction before broadcasting or recording an attestation
 * submission: checks fee payer, signatures, program id, PDA, author signer key,
 * and byte-exact `attest_take` instruction arguments for `take`.
 */
export function inspectSignedAttestationTransaction(input: {
  signedTransactionBase64: string;
  expectedProgramId: PublicKey;
  expectedAuthorWallet: PublicKey;
  take: AttestableTakeInput;
}): { ok: true; tx: Transaction; pda: PublicKey; args: AttestTakeArgs } | { ok: false; error: string } {
  let tx: Transaction;
  try {
    tx = Transaction.from(Buffer.from(input.signedTransactionBase64, "base64"));
  } catch {
    return { ok: false, error: "signedTransaction is not a valid Solana transaction" };
  }

  if (!tx.feePayer || !tx.feePayer.equals(input.expectedAuthorWallet)) {
    return {
      ok: false,
      error: "transaction fee payer does not match the signed-in wallet",
    };
  }

  let validSigs = false;
  try {
    validSigs = tx.verifySignatures();
  } catch {
    validSigs = false;
  }
  if (!validSigs) {
    return {
      ok: false,
      error: "transaction is missing a valid signature from the required signer",
    };
  }

  const { args } = buildAttestTakeArgs(input.take);
  const [expectedPda] = deriveTakeAttestationPda(args.takeId, input.expectedProgramId);
  const expectedData = encodeAttestTakeData(args);

  const matchingIx = tx.instructions.find((ix) => ix.programId.equals(input.expectedProgramId));
  if (!matchingIx) {
    return {
      ok: false,
      error: "transaction contains no instruction targeting the Take attestation program",
    };
  }
  if (matchingIx.keys.length < 3) {
    return { ok: false, error: "attest_take instruction has too few accounts" };
  }
  if (!matchingIx.keys[0].pubkey.equals(expectedPda) || !matchingIx.keys[0].isWritable) {
    return { ok: false, error: "attest_take PDA account does not match this Take" };
  }
  if (
    !matchingIx.keys[1].pubkey.equals(input.expectedAuthorWallet) ||
    !matchingIx.keys[1].isSigner ||
    !matchingIx.keys[1].isWritable
  ) {
    return { ok: false, error: "attest_take author account must be the signed-in wallet signer" };
  }
  if (!matchingIx.keys[2].pubkey.equals(SystemProgram.programId)) {
    return { ok: false, error: "attest_take system_program account is invalid" };
  }
  if (!bytesEqual(matchingIx.data, expectedData)) {
    return {
      ok: false,
      error: "attest_take instruction payload does not match this Take's canonical attestation",
    };
  }

  return { ok: true, tx, pda: expectedPda, args };
}

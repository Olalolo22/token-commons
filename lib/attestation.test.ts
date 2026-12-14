import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  ATTEST_TAKE_DISCRIMINATOR,
  AUTHOR_KIND_AGENT,
  AUTHOR_KIND_HUMAN,
  TAKE_ATTESTATION_ACCOUNT_DISCRIMINATOR,
  TAKE_ATTESTATION_ACCOUNT_SPACE,
  TAKE_ATTESTATION_SCHEMA_VERSION,
  TAKE_ATTESTATION_SEED,
  buildAttestTakeArgs,
  buildAttestTakeInstruction,
  buildCanonicalTakePayload,
  canonicalJson,
  decodeAttestTakeData,
  decodeTakeAttestationAccount,
  deriveTakeAttestationPda,
  encodeAttestTakeData,
  encodeTakeAttestationAccount,
  hashCanonicalTake,
  hashTakeId,
  inspectSignedAttestationTransaction,
  serializeCanonicalTake,
  toHex,
  verifyAttestationAgainstTake,
  type AttestableTakeInput,
  type OnChainTakeAttestation,
} from "./attestation";

/**
 * Round-trip canonicalisation, Borsh layout, PDA, and verifier tests (#20).
 *
 * Written ahead of the Anchor program to lock down the primary failure mode:
 * byte-identical content-hash canonicalisation between server and verifier.
 */

const SAMPLE_PROGRAM_ID = Keypair.generate().publicKey;

function baseTake(overrides: Partial<AttestableTakeInput> = {}): AttestableTakeInput {
  return {
    id: "take_01j9k8m7n6p5q4r3s2t1",
    token_network: "solana-mainnet-beta",
    token_address: "So11111111111111111111111111111111111111112",
    author_type: "human",
    author_id: "acc_ada_lovelace",
    title: "SOL fee market stays resilient through Q1",
    body: "Validator fee burn and priority fees remain elevated while DEX share holds above 30%.\nNo reliance on inflationary emissions.",
    stance: "bullish",
    horizon_type: "duration",
    horizon_value: "30d",
    horizon_at: "2027-01-12T00:00:00.000Z",
    invalidation_conditions_json: JSON.stringify([
      "Daily DEX volume drops below $500M for 14 consecutive days",
      "Mainnet halt exceeding 4 hours",
    ]),
    forecast_spec_json: JSON.stringify({
      metric: "price",
      operator: ">=",
      target: 185.5,
      quote_unit: "USD",
    }),
    baseline_snapshot_id: "snap_20261213_sol",
    parent_take_id: null,
    version_of_take_id: null,
    ...overrides,
  };
}

test("Anchor discriminators match sha256(namespace:name)[0..8]", () => {
  const expectedIx = createHash("sha256").update("global:attest_take", "utf8").digest().subarray(0, 8);
  const expectedAcct = createHash("sha256")
    .update("account:TakeAttestation", "utf8")
    .digest()
    .subarray(0, 8);

  assert.deepEqual(Buffer.from(ATTEST_TAKE_DISCRIMINATOR), expectedIx);
  assert.deepEqual(Buffer.from(TAKE_ATTESTATION_ACCOUNT_DISCRIMINATOR), expectedAcct);
  assert.equal(TAKE_ATTESTATION_ACCOUNT_SPACE, 188);
});

test("canonicalJson is invariant to key order and normalizes -0 while refusing non-finite numbers", () => {
  const a = canonicalJson({ z: 1, a: { d: -0, c: [3, 2, 1], b: null }, m: "ok" });
  const b = canonicalJson({ m: "ok", a: { b: null, c: [3, 2, 1], d: 0 }, z: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"b":null,"c":[3,2,1],"d":0},"m":"ok","z":1}');

  assert.throws(() => canonicalJson({ x: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson({ x: Number.POSITIVE_INFINITY }), /non-finite/);
});

test("server vs verifier canonicalization produces byte-identical hashes across PG jsonb/ISO/CRLF variations", () => {
  const serverRow = baseTake();

  // Simulate a Postgres jsonb read (reordered object keys, parsed objects instead of JSON strings),
  // a different ISO-8601 timezone spelling for the exact same instant, and CRLF line endings.
  const verifierCopy = baseTake({
    horizon_at: "2027-01-11T19:00:00-05:00", // exact same Unix second as 2027-01-12T00:00:00.000Z
    body: serverRow.body.replace(/\n/g, "\r\n"),
    invalidation_conditions_json: [
      "Daily DEX volume drops below $500M for 14 consecutive days",
      "Mainnet halt exceeding 4 hours",
    ],
    forecast_spec_json: {
      quote_unit: "USD",
      target: 185.5,
      operator: ">=",
      metric: "price",
    },
  });

  const payloadA = buildCanonicalTakePayload(serverRow);
  const payloadB = buildCanonicalTakePayload(verifierCopy);

  assert.equal(payloadA.schemaVersion, TAKE_ATTESTATION_SCHEMA_VERSION);
  assert.deepEqual(serializeCanonicalTake(payloadA), serializeCanonicalTake(payloadB));
  assert.equal(toHex(hashCanonicalTake(payloadA)), toHex(hashCanonicalTake(payloadB)));
});

test("mutable metadata changes do not alter the canonical content_hash", () => {
  const base = baseTake();
  const withMutableFields = {
    ...base,
    status: "superseded",
    endorsement_count: 42,
    challenge_count: 9,
    fork_count: 3,
    author_name: "renamed handle",
  };

  const hashBefore = toHex(hashCanonicalTake(buildCanonicalTakePayload(base)));
  const hashAfter = toHex(hashCanonicalTake(buildCanonicalTakePayload(withMutableFields)));
  assert.equal(hashBefore, hashAfter);
});

test("changing any single character of an immutable field changes content_hash", () => {
  const original = baseTake();
  const originalHash = toHex(hashCanonicalTake(buildCanonicalTakePayload(original)));

  const mutations: Array<[string, Partial<AttestableTakeInput>]> = [
    ["title", { title: original.title + "." }],
    ["body", { body: original.body.replace("30%", "31%") }],
    ["stance", { stance: "bearish" }],
    ["horizon_at", { horizon_at: "2027-01-12T00:00:01.000Z" }],
    ["invalidation", { invalidation_conditions_json: JSON.stringify(["Changed invalidation"]) }],
    ["forecast", { forecast_spec_json: JSON.stringify({ metric: "price", operator: ">=", target: 186, quote_unit: "USD" }) }],
    ["baseline_snapshot_id", { baseline_snapshot_id: "snap_other" }],
    ["parent_take_id", { parent_take_id: "take_parent_1" }],
    ["version_of_take_id", { version_of_take_id: "take_v1" }],
    ["token_address", { token_address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }],
    ["author_id", { author_id: "acc_bob" }],
    ["author_type", { author_type: "agent" }],
  ];

  for (const [label, patch] of mutations) {
    const mutatedHash = toHex(hashCanonicalTake(buildCanonicalTakePayload(baseTake(patch))));
    assert.notEqual(mutatedHash, originalHash, `mutating ${label} must change content_hash`);
  }
});

test("attest_take Borsh instruction round-trips cleanly for root, fork, revision, and agent Takes", () => {
  const cases: Array<{ label: string; take: AttestableTakeInput; expectedKind: 0 | 1 }> = [
    { label: "human root", take: baseTake(), expectedKind: AUTHOR_KIND_HUMAN },
    {
      label: "human fork",
      take: baseTake({ parent_take_id: "take_root_abc" }),
      expectedKind: AUTHOR_KIND_HUMAN,
    },
    {
      label: "human revision",
      take: baseTake({ version_of_take_id: "take_v1_xyz" }),
      expectedKind: AUTHOR_KIND_HUMAN,
    },
    {
      label: "agent root",
      take: baseTake({ author_type: "agent", author_id: "agent_macro_1" }),
      expectedKind: AUTHOR_KIND_AGENT,
    },
  ];

  for (const c of cases) {
    const { args } = buildAttestTakeArgs(c.take);
    assert.equal(args.authorKind, c.expectedKind, c.label);

    const encoded = encodeAttestTakeData(args);
    const decoded = decodeAttestTakeData(encoded);

    assert.deepEqual(decoded.takeId, args.takeId, `${c.label}: takeId`);
    assert.equal(decoded.authorKind, args.authorKind, `${c.label}: authorKind`);
    assert.deepEqual(decoded.contentHash, args.contentHash, `${c.label}: contentHash`);
    assert.deepEqual(decoded.parent, args.parent, `${c.label}: parent`);
    assert.deepEqual(decoded.versionOf, args.versionOf, `${c.label}: versionOf`);
    assert.equal(decoded.horizonAt, args.horizonAt, `${c.label}: horizonAt`);
  }

  // A Take cannot be both a fork and a revision (PRODUCT §4 / lib/revisions.ts).
  assert.throws(
    () =>
      buildAttestTakeArgs(
        baseTake({ parent_take_id: "take_parent", version_of_take_id: "take_prev" }),
      ),
    /both parent/,
  );

  // Self-referencing lineage is refused.
  assert.throws(
    () => buildAttestTakeArgs(baseTake({ parent_take_id: baseTake().id })),
    /cannot equal takeId/,
  );
});

test("TakeAttestation account Borsh codec round-trips tightly packed and 188-byte padded PDA buffers", () => {
  const author = Keypair.generate().publicKey;
  const variants: Array<Partial<AttestableTakeInput>> = [
    {},
    { parent_take_id: "take_parent_99" },
    { version_of_take_id: "take_v1_88" },
    { author_type: "agent", author_id: "agent_01" },
  ];

  for (const patch of variants) {
    const take = baseTake(patch);
    const { args } = buildAttestTakeArgs(take);
    const [pda, bump] = deriveTakeAttestationPda(take.id, SAMPLE_PROGRAM_ID);

    // Verify PDA matches canonical seeds ["take", sha256(take.id)]
    const recomputed = PublicKey.createProgramAddressSync(
      [Buffer.from(TAKE_ATTESTATION_SEED, "utf8"), Buffer.from(hashTakeId(take.id)), Buffer.from([bump])],
      SAMPLE_PROGRAM_ID,
    );
    assert.equal(recomputed.toBase58(), pda.toBase58());

    const record: OnChainTakeAttestation = {
      takeId: args.takeId,
      author,
      authorKind: args.authorKind,
      contentHash: args.contentHash,
      parent: args.parent,
      versionOf: args.versionOf,
      horizonAt: args.horizonAt,
      publishedAt: 1797152400,
      bump,
    };

    for (const padded of [false, true]) {
      const bytes = encodeTakeAttestationAccount(record, padded);
      if (padded) assert.equal(bytes.length, TAKE_ATTESTATION_ACCOUNT_SPACE);
      const decoded = decodeTakeAttestationAccount(bytes);

      assert.deepEqual(decoded.takeId, record.takeId);
      assert.equal(decoded.author.toBase58(), record.author.toBase58());
      assert.equal(decoded.authorKind, record.authorKind);
      assert.deepEqual(decoded.contentHash, record.contentHash);
      assert.deepEqual(decoded.parent, record.parent);
      assert.deepEqual(decoded.versionOf, record.versionOf);
      assert.equal(decoded.horizonAt, record.horizonAt);
      assert.equal(decoded.publishedAt, record.publishedAt);
      assert.equal(decoded.bump, record.bump);
    }
  }

  // Bad discriminator is rejected cleanly.
  const corrupt = Buffer.alloc(TAKE_ATTESTATION_ACCOUNT_SPACE);
  assert.throws(() => decodeTakeAttestationAccount(corrupt), /discriminator/);
});

test("verifyAttestationAgainstTake passes on honest Takes and catches DB tampering or wrong signer", () => {
  const authorKeypair = Keypair.generate();
  const otherKeypair = Keypair.generate();
  const take = baseTake({ parent_take_id: "take_parent_77" });
  const { args } = buildAttestTakeArgs(take);
  const [pda, bump] = deriveTakeAttestationPda(take.id, SAMPLE_PROGRAM_ID);

  const onChain: OnChainTakeAttestation = {
    takeId: args.takeId,
    author: authorKeypair.publicKey,
    authorKind: args.authorKind,
    contentHash: args.contentHash,
    parent: args.parent,
    versionOf: args.versionOf,
    horizonAt: args.horizonAt,
    publishedAt: 1797152400,
    bump,
  };

  // Honest round-trip passes.
  const ok = verifyAttestationAgainstTake({
    take,
    onChain,
    expectedAuthorWallets: [authorKeypair.publicKey.toBase58()],
    expectedPda: pda,
    programId: SAMPLE_PROGRAM_ID,
  });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.mismatches, []);

  // Tampered body in database fails verification with an explicit content_hash mismatch.
  const tampered = baseTake({
    parent_take_id: "take_parent_77",
    body: take.body + " (silently edited later)",
  });
  const badBody = verifyAttestationAgainstTake({
    take: tampered,
    onChain,
    expectedAuthorWallets: [authorKeypair.publicKey.toBase58()],
  });
  assert.equal(badBody.valid, false);
  assert.ok(badBody.mismatches.some((m) => m.includes("content_hash")));

  // Mismatched signer wallet fails verification.
  const badSigner = verifyAttestationAgainstTake({
    take,
    onChain,
    expectedAuthorWallets: [otherKeypair.publicKey.toBase58()],
  });
  assert.equal(badSigner.valid, false);
  assert.ok(badSigner.mismatches.some((m) => m.includes("author wallet")));
});

test("inspectSignedAttestationTransaction accepts an author-signed attest_take tx and rejects tampered/wrong-signer txs", () => {
  const author = Keypair.generate();
  const stranger = Keypair.generate();
  const take = baseTake();
  const { args } = buildAttestTakeArgs(take);
  const { instruction } = buildAttestTakeInstruction({
    programId: SAMPLE_PROGRAM_ID,
    author: author.publicKey,
    args,
  });

  const tx = new Transaction({
    feePayer: author.publicKey,
    recentBlockhash: PublicKey.default.toBase58(),
  }).add(instruction);
  tx.sign(author);

  const signedBase64 = tx.serialize().toString("base64");

  const accepted = inspectSignedAttestationTransaction({
    signedTransactionBase64: signedBase64,
    expectedProgramId: SAMPLE_PROGRAM_ID,
    expectedAuthorWallet: author.publicKey,
    take,
  });
  assert.equal(accepted.ok, true);

  // Reject when verified against a different Take (prevents receipt spoofing).
  const wrongTake = inspectSignedAttestationTransaction({
    signedTransactionBase64: signedBase64,
    expectedProgramId: SAMPLE_PROGRAM_ID,
    expectedAuthorWallet: author.publicKey,
    take: baseTake({ id: "take_different_id" }),
  });
  assert.equal(wrongTake.ok, false);

  // Reject when expected author wallet differs.
  const wrongAuthor = inspectSignedAttestationTransaction({
    signedTransactionBase64: signedBase64,
    expectedProgramId: SAMPLE_PROGRAM_ID,
    expectedAuthorWallet: stranger.publicKey,
    take,
  });
  assert.equal(wrongAuthor.ok, false);
});

test("Anchor program source matches the approved #20 account layout, PDA seeds, and scope guardrails", () => {
  const programPath = path.join(process.cwd(), "programs", "take_attestation", "src", "lib.rs");
  if (!fs.existsSync(programPath)) {
    // Allow running round-trip tests strictly before program creation (per #20 order).
    return;
  }
  const src = fs.readFileSync(programPath, "utf8");
  assert.match(src, /pub struct TakeAttestation/, "Anchor account struct TakeAttestation must exist");
  assert.match(src, /pub fn attest_take\b/, "attest_take instruction must exist");
  assert.match(src, /b"take"/, "PDA seed must be literal b\"take\"");
  assert.match(src, /init,\s*payer\s*=\s*author/, "PDA init prevents duplicate overwrites");
  assert.match(src, /Clock::get\(\)\?\.unix_timestamp/, "published_at must come from chain Clock");
  assert.match(src, /pub take_id:\s*\[u8;\s*32\]/);
  assert.match(src, /pub author:\s*Pubkey/);
  assert.match(src, /pub author_kind:\s*u8/);
  assert.match(src, /pub content_hash:\s*\[u8;\s*32\]/);
  assert.match(src, /pub parent:\s*Option<\[u8;\s*32\]>/);
  assert.match(src, /pub version_of:\s*Option<\[u8;\s*32\]>/);
  assert.match(src, /pub horizon_at:\s*i64/);
  assert.match(src, /pub published_at:\s*i64/);
  assert.match(src, /pub bump:\s*u8/);
  // Scope exclusions from #20 (D-018, §7, D-008): no escrow, bounty, staking, derivatives.
  assert.doesNotMatch(src, /\b(escrow|bounty|stake|staking|derivative|perp)\b/i);
});

test("take_attestations store handles pre-broadcast write, failed-write retry, confirmation, and duplicate refusal", async () => {
  const { newDb } = await import("pg-mem");
  const {
    beginAttestationAttempt,
    canAccountAttestTake,
    getTakeAttestation,
    listVerifiedWalletsForTakeAuthor,
    markAttestationConfirmed,
    markAttestationFailed,
  } = await import("./attestation-store");

  const mem = newDb();
  const schema = fs.readFileSync(path.join(process.cwd(), "lib", "schema.sql"), "utf8");
  mem.public.none(schema);
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();

  const db = {
    query: async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      (await pool.query(sql, params)).rows as T[],
    queryOne: async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      (await pool.query(sql, params)).rows[0] as T | undefined,
    execute: async (sql: string, params: unknown[] = []) =>
      (await pool.query(sql, params)).rowCount ?? 0,
  };

  const authorWallet = Keypair.generate().publicKey.toBase58();
  const operatorWallet = Keypair.generate().publicKey.toBase58();

  await db.execute("INSERT INTO accounts (id, display_name) VALUES ($1, $2)", ["acc_author", "Ada"]);
  await db.execute("INSERT INTO accounts (id, display_name) VALUES ($1, $2)", ["acc_other", "Bo"]);
  await db.execute(
    "INSERT INTO wallet_identities (id, account_id, network, wallet_address) VALUES ($1,$2,$3,$4)",
    ["wal_1", "acc_author", "solana-devnet", authorWallet],
  );
  await db.execute(
    "INSERT INTO wallet_identities (id, account_id, network, wallet_address) VALUES ($1,$2,$3,$4)",
    ["wal_2", "acc_other", "solana-devnet", operatorWallet],
  );
  await db.execute(
    "INSERT INTO tokens (id, network, address, symbol, name, metadata_source) VALUES ($1,$2,$3,$4,$5,$6)",
    ["tok_sol", "solana-mainnet-beta", "So11111111111111111111111111111111111111112", "SOL", "Solana", "seed"],
  );
  await db.execute(
    `INSERT INTO agents (id, name, operator_account_id, description, model_label)
     VALUES ($1,$2,$3,$4,$5)`,
    ["agt_1", "Macro Desk", "acc_other", "test agent", "stub"],
  );
  await db.execute(
    `INSERT INTO takes
       (id, token_id, author_type, author_id, title, body, stance, horizon_type, horizon_value, horizon_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      "take_1",
      "tok_sol",
      "human",
      "acc_author",
      "SOL thesis",
      "A sufficiently detailed thesis body for attestation storage testing.",
      "bullish",
      "duration",
      "30d",
      "2027-01-12T00:00:00.000Z",
    ],
  );

  // Author authorization & wallet lookup
  assert.equal(
    await canAccountAttestTake({ author_type: "human", author_id: "acc_author" }, "acc_author", db),
    true,
  );
  assert.equal(
    await canAccountAttestTake({ author_type: "human", author_id: "acc_author" }, "acc_other", db),
    false,
  );
  assert.equal(
    await canAccountAttestTake({ author_type: "agent", author_id: "agt_1" }, "acc_other", db),
    true,
  );
  assert.deepEqual(
    await listVerifiedWalletsForTakeAuthor({ author_type: "human", author_id: "acc_author" }, db),
    [authorWallet],
  );
  assert.deepEqual(
    await listVerifiedWalletsForTakeAuthor({ author_type: "agent", author_id: "agt_1" }, db),
    [operatorWallet],
  );

  const [pda] = deriveTakeAttestationPda("take_1", SAMPLE_PROGRAM_ID);
  const input = {
    takeId: "take_1",
    network: "solana-devnet",
    programId: SAMPLE_PROGRAM_ID.toBase58(),
    pdaAddress: pda.toBase58(),
    authorWallet,
    authorKind: AUTHOR_KIND_HUMAN,
    takeIdHash: toHex(hashTakeId("take_1")),
    contentHash: toHex(hashCanonicalTake(buildCanonicalTakePayload(baseTake({ id: "take_1" })))),
    schemaVersion: TAKE_ATTESTATION_SCHEMA_VERSION,
  };

  // 1. Pre-broadcast submitted row
  const first = await beginAttestationAttempt(input, db);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.record.status, "submitted");

  // Concurrent attempt while submitted is refused cleanly
  const whileInFlight = await beginAttestationAttempt(input, db);
  assert.equal(whileInFlight.ok, false);
  if (!whileInFlight.ok) assert.equal(whileInFlight.code, "in_progress");

  // 2. Failed write path is recorded cleanly
  await markAttestationFailed(
    { id: first.record.id, errorMessage: "RPC simulation failed: insufficient lamports" },
    db,
  );
  const failedRow = await getTakeAttestation("take_1", db);
  assert.equal(failedRow?.status, "failed");
  assert.match(failedRow?.error_message ?? "", /insufficient lamports/);

  // 3. Retry after failure reuses the record and moves back to submitted
  const retry = await beginAttestationAttempt(input, db);
  assert.equal(retry.ok, true);
  if (!retry.ok) return;
  assert.equal(retry.record.id, first.record.id);
  assert.equal(retry.record.status, "submitted");
  assert.equal(retry.record.error_message, null);

  // 4. Confirmation stores signature, slot, and chain Clock timestamp
  await markAttestationConfirmed(
    {
      id: retry.record.id,
      txSignature: "5sigConfirmedExample11111111111111111111111111111111",
      slot: 345678901,
      publishedAtIso: "2026-12-13T09:15:00.000Z",
    },
    db,
  );
  const confirmedRow = await getTakeAttestation("take_1", db);
  assert.equal(confirmedRow?.status, "confirmed");
  assert.equal(confirmedRow?.slot, 345678901);
  assert.equal(confirmedRow?.tx_signature, "5sigConfirmedExample11111111111111111111111111111111");

  // 5. Republishing once confirmed is refused cleanly
  const dup = await beginAttestationAttempt(input, db);
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.code, "already_confirmed");

  await pool.end();
});

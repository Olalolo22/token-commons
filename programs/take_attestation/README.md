# `take_attestation` — Solana Anchor Program (#20)

Minimal, write-once on-chain attestation program for Token Commons Takes (`PRODUCT §4`, `ARCHITECTURE §8`, `D-001`).

## Account & PDA Layout

- **Seeds**: `["take", sha256(canonical_take_id)]`
- **Account**: `TakeAttestation` (`188` bytes allocated, `~0.0022 SOL` rent)
  - `8` bytes: Anchor discriminator (`sha256("account:TakeAttestation")[0..8]`)
  - `32` bytes: `take_id: [u8; 32]` (`sha256(utf8(take.id))`)
  - `32` bytes: `author: Pubkey`
  - `1` byte: `author_kind: u8` (`0 = human`, `1 = agent`)
  - `32` bytes: `content_hash: [u8; 32]` (`sha256(utf8(canonicalJson(payload_v1)))`)
  - `1..=33` bytes: `parent: Option<[u8; 32]>`
  - `1..=33` bytes: `version_of: Option<[u8; 32]>`
  - `8` bytes: `horizon_at: i64` (Unix seconds, LE)
  - `8` bytes: `published_at: i64` (Unix seconds from Solana `Clock`, LE)
  - `1` byte: `bump: u8`

## Instruction

- `attest_take(take_id, author_kind, content_hash, parent, version_of, horizon_at)`
  - Signer must equal `author` and pays PDA rent.
  - Uses `#[account(init, ...)]` so attesting the same `take_id` twice is a hard on-chain failure rather than an overwrite.
  - Discriminator: `sha256("global:attest_take")[0..8]`.

## Build & Deploy to Devnet

Requires Solana CLI and Anchor CLI (`0.30.1`) with a funded devnet keypair:

```bash
# 1. Sync generated program keypair into Anchor.toml and declare_id!
anchor keys sync

# 2. Build BPF binary & IDL
anchor build

# 3. Deploy to Solana devnet
anchor deploy --provider.cluster devnet

# 4. Copy the deployed program id into .env
# TAKE_ATTESTATION_PROGRAM_ID=<deployed-program-id>
```

## Independent Verification

Any third party can fetch `GET /api/takes/{takeId}/attestation`, compute `sha256(canonicalJson)` and `sha256(takeId)`, derive PDA `["take", takeIdHash]` under `programId`, and verify every field against the Solana RPC account data via `lib/attestation.ts`.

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

## Live Devnet Deployment

- **Network**: Solana Devnet (`https://api.devnet.solana.com`)
- **Program ID**: `GQrGbfY4NYq5xotkrzpm3N5HfkhqoTn2wht3feTTU8KJ`
- **Deploy transaction**: `5QYqN8eQtniZDXBDECCR8zu3PnQZqEdzxXqiNHMazgEMDrBfkctPMQCj33eJD4SdSMitTSqvZLtj6uwicANwqecd`
- **Verified smoke-test PDA**: `HuTpsZwSRARzniP2EB9FjVFHuAmEsgf8VDxdUAthPkFq` (tx `sLbXESd5XWgC5Km2mGRBx37a1YrucfLuPEQuo88tH2atuRqLjutNb3M844SKNjZeosQzFJh9XE3FM6AbbbGpSeS`)

## Build & Deploy to Devnet

Requires Solana CLI (`cargo-build-sbf`) or Anchor CLI (`0.30.x`) with a funded devnet keypair:

```bash
# 1. Build BPF binary
cargo-build-sbf --manifest-path programs/take_attestation/Cargo.toml --sbf-out-dir target/deploy

# 2. Deploy to Solana devnet
solana program deploy target/deploy/take_attestation.so --program-id target/deploy/take_attestation-keypair.json --url https://api.devnet.solana.com

# 3. Set the deployed program id in .env
TAKE_ATTESTATION_PROGRAM_ID=GQrGbfY4NYq5xotkrzpm3N5HfkhqoTn2wht3feTTU8KJ
```

## Independent Verification

Any third party can fetch `GET /api/takes/{takeId}/attestation`, compute `sha256(canonicalJson)` and `sha256(takeId)`, derive PDA `["take", takeIdHash]` under `programId`, and verify every field against the Solana RPC account data via `lib/attestation.ts`.

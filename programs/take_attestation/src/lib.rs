use anchor_lang::prelude::*;

pub mod validation;
use validation::{validate_attestation_args, ValidationFailure, TAKE_ATTESTATION_SPACE};

// Placeholder program id; run `anchor keys sync` before building/deploying to devnet.
declare_id!("F5K7QedNUjd6qzMcsVcJF972mDJYhaUGybAn2AhLvT3g");

/// Token Commons Take Attestation Program (#20).
///
/// Anchors the immutable publication commitment of a Take onto Solana so any
/// third party can verify when a Take was published and prove its canonical
/// payload has not been altered since publication (PRODUCT §4, ARCHITECTURE §8, D-001).
///
/// Scope is strictly attestation: one PDA per Take at seeds `["take", take_id]`,
/// one write-once `attest_take` instruction, and no funds custody or token mechanics.
#[program]
pub mod take_attestation {
    use super::*;

    /// Record an immutable on-chain attestation for a published Take.
    ///
    /// - `author` must sign the transaction and pays rent for the PDA (~0.002 SOL).
    /// - `published_at` is stamped exclusively from the Solana cluster `Clock`.
    /// - Because the PDA uses `#[account(init, ...)]` with seeds `["take", take_id]`,
    ///   attempting to attest the same `take_id` twice fails cleanly rather than
    ///   overwriting the original record.
    pub fn attest_take(
        ctx: Context<AttestTake>,
        take_id: [u8; 32],
        author_kind: u8,
        content_hash: [u8; 32],
        parent: Option<[u8; 32]>,
        version_of: Option<[u8; 32]>,
        horizon_at: i64,
    ) -> Result<()> {
        validate_attestation_args(
            &take_id,
            author_kind,
            &content_hash,
            parent.as_ref(),
            version_of.as_ref(),
            horizon_at,
        )
        .map_err(AttestationError::from)?;

        let published_at = Clock::get()?.unix_timestamp;
        let attestation = &mut ctx.accounts.attestation;

        attestation.take_id = take_id;
        attestation.author = ctx.accounts.author.key();
        attestation.author_kind = author_kind;
        attestation.content_hash = content_hash;
        attestation.parent = parent;
        attestation.version_of = version_of;
        attestation.horizon_at = horizon_at;
        attestation.published_at = published_at;
        attestation.bump = ctx.bumps.attestation;

        emit!(TakeAttested {
            attestation: attestation.key(),
            take_id,
            author: attestation.author,
            author_kind,
            content_hash,
            parent,
            version_of,
            horizon_at,
            published_at,
        });

        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(take_id: [u8; 32])]
pub struct AttestTake<'info> {
    #[account(
        init,
        payer = author,
        space = TakeAttestation::SPACE,
        seeds = [b"take", take_id.as_ref()],
        bump,
    )]
    pub attestation: Account<'info, TakeAttestation>,

    /// Signer must equal `attestation.author`; funds rent for the one-time PDA.
    #[account(mut)]
    pub author: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[account]
pub struct TakeAttestation {
    /// sha256 of the canonical Take id string (e.g. "take_...").
    pub take_id: [u8; 32],
    /// Wallet that published/attested the Take.
    pub author: Pubkey,
    /// 0 = human, 1 = agent.
    pub author_kind: u8,
    /// sha256 of the canonical JSON payload (`token-commons.take.v1`).
    pub content_hash: [u8; 32],
    /// Optional sha256(parent_take_id) when this Take is a fork.
    pub parent: Option<[u8; 32]>,
    /// Optional sha256(version_of_take_id) when this Take is a revision.
    pub version_of: Option<[u8; 32]>,
    /// Claim horizon as Unix seconds.
    pub horizon_at: i64,
    /// Publication timestamp stamped from the Solana cluster Clock (Unix seconds).
    pub published_at: i64,
    /// PDA bump seed.
    pub bump: u8,
}

impl TakeAttestation {
    pub const SPACE: usize = TAKE_ATTESTATION_SPACE;
}

#[event]
pub struct TakeAttested {
    pub attestation: Pubkey,
    pub take_id: [u8; 32],
    pub author: Pubkey,
    pub author_kind: u8,
    pub content_hash: [u8; 32],
    pub parent: Option<[u8; 32]>,
    pub version_of: Option<[u8; 32]>,
    pub horizon_at: i64,
    pub published_at: i64,
}

#[error_code]
pub enum AttestationError {
    #[msg("author_kind must be 0 (human) or 1 (agent)")]
    InvalidAuthorKind,
    #[msg("take_id hash cannot be all zeros")]
    EmptyTakeId,
    #[msg("content_hash cannot be all zeros")]
    EmptyContentHash,
    #[msg("horizon_at must be a positive Unix timestamp")]
    InvalidHorizon,
    #[msg("parent or version_of hash cannot equal take_id")]
    SelfReference,
    #[msg("a Take cannot attest both parent (fork) and version_of (revision)")]
    BothParentAndRevision,
}

impl From<ValidationFailure> for AttestationError {
    fn from(value: ValidationFailure) -> Self {
        match value {
            ValidationFailure::InvalidAuthorKind => AttestationError::InvalidAuthorKind,
            ValidationFailure::EmptyTakeId => AttestationError::EmptyTakeId,
            ValidationFailure::EmptyContentHash => AttestationError::EmptyContentHash,
            ValidationFailure::InvalidHorizon => AttestationError::InvalidHorizon,
            ValidationFailure::SelfReference => AttestationError::SelfReference,
            ValidationFailure::BothParentAndRevision => AttestationError::BothParentAndRevision,
        }
    }
}

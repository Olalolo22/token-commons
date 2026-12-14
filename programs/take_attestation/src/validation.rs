//! Pure validation rules and byte-layout constants for `take_attestation`.
//!
//! Kept free of external crate dependencies so the exact invariant checks and
//! account-size calculations can be compiled and tested directly with `rustc`.

pub const TAKE_SEED: &[u8] = b"take";
pub const AUTHOR_KIND_HUMAN: u8 = 0;
pub const AUTHOR_KIND_AGENT: u8 = 1;

/// Exact fixed Anchor account allocation size in bytes:
///   8  (Anchor discriminator)
/// + 32 (take_id: [u8; 32])
/// + 32 (author: Pubkey)
/// + 1  (author_kind: u8)
/// + 32 (content_hash: [u8; 32])
/// + 33 (parent: Option<[u8; 32]>)
/// + 33 (version_of: Option<[u8; 32]>)
/// + 8  (horizon_at: i64)
/// + 8  (published_at: i64)
/// + 1  (bump: u8)
/// = 188 bytes (~0.0022 SOL rent on Solana).
pub const TAKE_ATTESTATION_SPACE: usize =
    8 + 32 + 32 + 1 + 32 + (1 + 32) + (1 + 32) + 8 + 8 + 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValidationFailure {
    InvalidAuthorKind,
    EmptyTakeId,
    EmptyContentHash,
    InvalidHorizon,
    SelfReference,
    BothParentAndRevision,
}

pub fn validate_attestation_args(
    take_id: &[u8; 32],
    author_kind: u8,
    content_hash: &[u8; 32],
    parent: Option<&[u8; 32]>,
    version_of: Option<&[u8; 32]>,
    horizon_at: i64,
) -> Result<(), ValidationFailure> {
    if author_kind != AUTHOR_KIND_HUMAN && author_kind != AUTHOR_KIND_AGENT {
        return Err(ValidationFailure::InvalidAuthorKind);
    }
    if *take_id == [0u8; 32] {
        return Err(ValidationFailure::EmptyTakeId);
    }
    if *content_hash == [0u8; 32] {
        return Err(ValidationFailure::EmptyContentHash);
    }
    if horizon_at <= 0 {
        return Err(ValidationFailure::InvalidHorizon);
    }
    if let Some(p) = parent {
        if *p == *take_id {
            return Err(ValidationFailure::SelfReference);
        }
    }
    if let Some(v) = version_of {
        if *v == *take_id {
            return Err(ValidationFailure::SelfReference);
        }
    }
    if parent.is_some() && version_of.is_some() {
        return Err(ValidationFailure::BothParentAndRevision);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_TAKE: [u8; 32] = [0x11; 32];
    const SAMPLE_HASH: [u8; 32] = [0x22; 32];
    const SAMPLE_PARENT: [u8; 32] = [0x33; 32];
    const SAMPLE_PREV: [u8; 32] = [0x44; 32];

    #[test]
    fn account_space_matches_typescript_codec() {
        assert_eq!(TAKE_ATTESTATION_SPACE, 188);
        assert_eq!(TAKE_SEED, b"take");
    }

    #[test]
    fn accepts_root_fork_revision_and_agent_takes() {
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, AUTHOR_KIND_HUMAN, &SAMPLE_HASH, None, None, 1_800_000_000),
            Ok(())
        );
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, AUTHOR_KIND_HUMAN, &SAMPLE_HASH, Some(&SAMPLE_PARENT), None, 1_800_000_000),
            Ok(())
        );
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, AUTHOR_KIND_HUMAN, &SAMPLE_HASH, None, Some(&SAMPLE_PREV), 1_800_000_000),
            Ok(())
        );
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, AUTHOR_KIND_AGENT, &SAMPLE_HASH, None, None, 1_800_000_000),
            Ok(())
        );
    }

    #[test]
    fn rejects_invalid_inputs() {
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, 2, &SAMPLE_HASH, None, None, 1_800_000_000),
            Err(ValidationFailure::InvalidAuthorKind)
        );
        assert_eq!(
            validate_attestation_args(&[0u8; 32], AUTHOR_KIND_HUMAN, &SAMPLE_HASH, None, None, 1_800_000_000),
            Err(ValidationFailure::EmptyTakeId)
        );
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, AUTHOR_KIND_HUMAN, &[0u8; 32], None, None, 1_800_000_000),
            Err(ValidationFailure::EmptyContentHash)
        );
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, AUTHOR_KIND_HUMAN, &SAMPLE_HASH, None, None, 0),
            Err(ValidationFailure::InvalidHorizon)
        );
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, AUTHOR_KIND_HUMAN, &SAMPLE_HASH, Some(&SAMPLE_TAKE), None, 1_800_000_000),
            Err(ValidationFailure::SelfReference)
        );
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, AUTHOR_KIND_HUMAN, &SAMPLE_HASH, None, Some(&SAMPLE_TAKE), 1_800_000_000),
            Err(ValidationFailure::SelfReference)
        );
        assert_eq!(
            validate_attestation_args(&SAMPLE_TAKE, AUTHOR_KIND_HUMAN, &SAMPLE_HASH, Some(&SAMPLE_PARENT), Some(&SAMPLE_PREV), 1_800_000_000),
            Err(ValidationFailure::BothParentAndRevision)
        );
    }
}

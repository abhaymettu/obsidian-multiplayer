//! Signature predicate (SPEC 5.3 B12) and CapCert chain validity (5.3, ADR-09).

use crate::wire::{self, err, CapCert};
use curve25519_dalek::edwards::CompressedEdwardsY;
use ed25519_dalek::{Signature, VerifyingKey};

/// P0-5: `next` renews `prev`, two encoded chains (`chain_len u8 || certs`) of one claimed Edit link: equal except
/// the leaf's expires_at and signature, the leaf a person's link cert (role 3, flags exactly is_link), both expiries
/// nonzero and `next`'s later. Signatures are checked where the presented chain is validated.
pub fn renews(prev: &[u8], next: &[u8]) -> bool {
    let n = 1 + wire::CERT_LEN;
    if prev.len() != next.len() || prev.len() < n || prev[0] != next[0] || prev[n..] != next[n..] {
        return false;
    }
    let (a, b) = (&prev[1..n], &next[1..n]);
    let (Ok(ca), Ok(cb)) = (CapCert::parse(a), CapCert::parse(b)) else { return false };
    ca.role == 3 && ca.flags == 1 && ca.expires_at != 0 && cb.expires_at > ca.expires_at
        && (0..wire::CERT_PAYLOAD_LEN).all(|i| (118..126).contains(&i) || a[i] == b[i])
}

/// Canonical encoding (y < p) and not of small order.
fn point_ok(b: &[u8; 32]) -> bool {
    let c = CompressedEdwardsY(*b);
    match c.decompress() {
        Some(p) => p.compress().0 == *b && !p.is_small_order(),
        None => false,
    }
}

/// `S < L`, canonical non-small-order `R` and `A`, cofactorless equation (`verify_strict`).
pub fn verify(public: &[u8; 32], msg: &[u8], sig: &[u8; 64]) -> bool {
    let r: [u8; 32] = sig[..32].try_into().unwrap();
    if !point_ok(public) || !point_ok(&r) {
        return false;
    }
    let Ok(vk) = VerifyingKey::from_bytes(public) else { return false };
    let s = Signature::from_bytes(sig);
    vk.verify_strict(msg, &s).is_ok()
}

pub fn verify_cert(c: &CapCert) -> bool {
    let mut m = b"obre1-cap-v1".to_vec();
    m.extend_from_slice(c.payload());
    verify(&c.issuer_pub, &m, c.sig().try_into().unwrap())
}

pub struct Leaf {
    pub cap_id: [u8; 16],
    pub role: u8,
    pub subject_pub: [u8; 32],
    pub expires_at: u64,
    pub min_epoch: u32,
    /// E-A1 `is_agent` (flags bit 1) on the leaf.
    pub is_agent: bool,
    /// The leaf's issuer: admin_pub for a length-1 chain, the issuing member (or sponsor) otherwise.
    pub sponsor: [u8; 32],
    /// Sponsored form (D18): a member-issued agent cert.
    pub sponsored: bool,
}

/// D18 derived cap_id of a sponsored agent cert.
pub fn sponsored_cap_id(sponsor_cap: &[u8; 16], subject_pub: &[u8; 32]) -> [u8; 16] {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"obre1-sponsored-cap-v1");
    h.update(sponsor_cap);
    h.update(subject_pub);
    h.finalize()[..16].try_into().unwrap()
}

/// E-A1 per-cert flag rules: reserved bits zero; is_agent needs is_link and role in 1..=3.
fn flags_ok(c: &CapCert) -> bool {
    if c.flags & 0xFC != 0 {
        return false;
    }
    if c.flags & 2 != 0 && (c.flags & 1 == 0 || !(1..=3).contains(&c.role)) {
        return false;
    }
    true
}

/// Chain validity, identical at relay and client. Err carries the relay error code:
/// 7 when the leaf's cap_id (or, in the admin form, the issuer's) is revoked, 2 for every other failure.
/// A sponsored chain whose sponsor cert is revoked is invalid (2): the sponsor no longer exists (NEG-21).
pub fn validate_chain(chain: &[CapCert], room_id: &[u8; 32], admin_pub: &[u8; 32], is_revoked: impl Fn(&[u8; 16]) -> bool) -> Result<Leaf, u16> {
    if chain.is_empty() || chain.len() > 2 {
        return Err(err::AUTH_FAILED);
    }
    for c in chain {
        if &c.room_id != room_id || !flags_ok(c) || !verify_cert(c) {
            return Err(err::AUTH_FAILED);
        }
    }
    let leaf = &chain[0];
    let mut sponsored = false;
    if chain.len() == 1 {
        if &leaf.issuer_pub != admin_pub {
            return Err(err::AUTH_FAILED);
        }
    } else {
        let mid = &chain[1];
        if mid.flags != 0 || leaf.issuer_pub != mid.subject_pub || &mid.issuer_pub != admin_pub || leaf.role >= 4 {
            return Err(err::AUTH_FAILED);
        }
        if mid.role == 4 {
            // Admin-delegated form [S 5.3 B1], unchanged.
        } else {
            // Sponsored form (D18).
            if mid.role != 3
                || leaf.flags != 0x03
                || leaf.cap_id != sponsored_cap_id(&mid.cap_id, &leaf.subject_pub)
                || leaf.role > mid.role
                || leaf.expires_at == 0
                || (mid.expires_at != 0 && leaf.expires_at > mid.expires_at)
                || leaf.min_epoch < mid.min_epoch
            {
                return Err(err::AUTH_FAILED);
            }
            if is_revoked(&mid.cap_id) && !is_revoked(&leaf.cap_id) {
                return Err(err::AUTH_FAILED);
            }
            sponsored = true;
        }
    }
    if chain.iter().any(|c| is_revoked(&c.cap_id)) {
        return Err(err::REVOKED);
    }
    let sponsor = if chain.len() == 1 { *admin_pub } else { leaf.issuer_pub };
    Ok(Leaf { cap_id: leaf.cap_id, role: leaf.role, subject_pub: leaf.subject_pub, expires_at: leaf.expires_at, min_epoch: leaf.min_epoch, is_agent: leaf.flags & 2 != 0, sponsor, sponsored })
}

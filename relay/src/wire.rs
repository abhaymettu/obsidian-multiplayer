//! OBRE-1 v1 framing and fixed layouts (SPEC 5.1, 5.3, 5.7, 5.10, 5.11, 5.14). Parsing only: the relay never decrypts.

use sha2::{Digest, Sha256};

pub const HDR: usize = 16;
pub const CERT_LEN: usize = 223;
pub const CERT_PAYLOAD_LEN: usize = 159;
pub const CKPT_HEADER_LEN: usize = 213;
pub const WRAP_LEN: usize = 120;
pub const ZERO32: [u8; 32] = [0u8; 32];
pub const ZERO16: [u8; 16] = [0u8; 16];

pub mod ft {
    pub const AUTH_CHALLENGE: u8 = 0x01;
    pub const AUTH_RESPONSE: u8 = 0x02;
    pub const AUTH_OK: u8 = 0x03;
    pub const PING: u8 = 0x04;
    pub const PONG: u8 = 0x05;
    pub const ERROR: u8 = 0x06;
    pub const SYNC_REQ: u8 = 0x07;
    pub const OP_BATCH: u8 = 0x08;
    pub const SYNC_CHECKPOINT: u8 = 0x09;
    pub const SYNC_DONE: u8 = 0x0A;
    pub const CAP_CERTS: u8 = 0x0B;
    pub const OP_DELTA: u8 = 0x10;
    pub const OP_COMMENT: u8 = 0x11;
    pub const OP_ACK: u8 = 0x12;
    pub const OP_FANOUT: u8 = 0x13;
    pub const CAP_QUERY: u8 = 0x14;
    pub const EPHEMERAL: u8 = 0x20;
    pub const PEER_GONE: u8 = 0x21;
    pub const CHECKPOINT_COMMIT: u8 = 0x30;
    pub const CHECKPOINT_ATTEST: u8 = 0x31;
    pub const CHECKPOINT_DISPUTE: u8 = 0x32;
    pub const CHECKPOINT_STATUS: u8 = 0x33;
    pub const STAMP_PUT: u8 = 0x40;
    pub const STAMP_FANOUT: u8 = 0x41;
    pub const EPOCH_ROTATE: u8 = 0x50;
}

pub mod err {
    pub const WS_CAPABILITY_DENIED: u16 = 1;
    pub const AUTH_FAILED: u16 = 2;
    pub const FRAME_TOO_LARGE: u16 = 3;
    pub const RATE_LIMITED: u16 = 4;
    pub const BAD_FRAME: u16 = 5;
    pub const CAS_CONFLICT: u16 = 6;
    pub const REVOKED: u16 = 7;
    pub const EPOCH_STALE: u16 = 8;
    pub const ROOM_NOT_FOUND: u16 = 9;
    pub const ANCHOR_PRUNED: u16 = 10;
    pub const UNSUPPORTED_VERSION: u16 = 11;
    pub const QUOTA_EXCEEDED: u16 = 12;
    /// SPEC 5.16: these close the socket after the ERROR frame.
    pub fn closes(code: u16) -> bool {
        matches!(code, 2 | 3 | 5 | 7 | 11)
    }
    pub fn name(code: u16) -> &'static str {
        match code {
            1 => "capability denied",
            2 => "auth failed",
            3 => "frame too large",
            4 => "rate limited",
            5 => "bad frame",
            6 => "cas conflict",
            7 => "revoked",
            8 => "epoch stale",
            9 => "room not found",
            10 => "anchor pruned",
            11 => "unsupported version",
            12 => "quota exceeded",
            _ => "error",
        }
    }
}

pub const MIB: usize = 1024 * 1024;
pub const OP_BODY_MAX: usize = 1_049_600;
pub const OP_BATCH_MAX_BODY: usize = 8 * MIB;
pub const OP_BATCH_MAX_COUNT: usize = 512;

pub fn known_type(t: u8) -> bool {
    matches!(t, 0x01..=0x08 | 0x09 | 0x0A | 0x0B | 0x10..=0x14 | 0x20 | 0x21 | 0x30..=0x33 | 0x40 | 0x41 | 0x50)
}

/// Fixed body sizes (B16). A fixed-size frame whose body_len differs is ERROR 5.
pub fn fixed_len(t: u8) -> Option<usize> {
    Some(match t {
        ft::AUTH_CHALLENGE => 132,
        ft::AUTH_OK => 6,
        ft::PING | ft::PONG => 8,
        ft::SYNC_REQ => 40,
        ft::SYNC_CHECKPOINT => 278,
        ft::SYNC_DONE => 40,
        ft::OP_ACK => 56,
        ft::EPHEMERAL => 184,
        ft::PEER_GONE => 16,
        ft::CHECKPOINT_COMMIT => 277,
        ft::CHECKPOINT_ATTEST | ft::CHECKPOINT_DISPUTE => 128,
        ft::CHECKPOINT_STATUS => 17,
        _ => return None,
    })
}

/// Maximum body sizes for variable frames (B16). Over cap: ERROR 3 and close.
pub fn cap_len(t: u8) -> usize {
    match t {
        ft::AUTH_RESPONSE => 555,
        ft::ERROR => 1028,
        ft::STAMP_PUT | ft::STAMP_FANOUT => 1024,
        ft::CAP_QUERY => 2 + 16 * 2000,
        ft::CAP_CERTS => 8 * MIB,
        ft::EPOCH_ROTATE => 262_144,
        ft::OP_DELTA | ft::OP_COMMENT => OP_BODY_MAX,
        ft::OP_FANOUT => 117 + OP_BODY_MAX.max(262_144),
        ft::OP_BATCH => OP_BATCH_MAX_BODY + 117 + OP_BODY_MAX,
        t => fixed_len(t).unwrap_or(0),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    pub version: u8,
    pub ftype: u8,
    pub flags: u8,
    pub suite: u8,
    pub epoch: u32,
    pub body_len: u32,
    pub request_id: u32,
}

pub fn encode(ftype: u8, epoch: u32, request_id: u32, body: &[u8]) -> Vec<u8> {
    let mut o = Vec::with_capacity(HDR + body.len());
    o.extend_from_slice(&[1, ftype, 0, 1]);
    o.extend_from_slice(&epoch.to_be_bytes());
    o.extend_from_slice(&(body.len() as u32).to_be_bytes());
    o.extend_from_slice(&request_id.to_be_bytes());
    o.extend_from_slice(body);
    o
}

pub fn error_frame(code: u16, epoch: u32, request_id: u32) -> Vec<u8> {
    let msg = err::name(code).as_bytes();
    let mut b = Vec::with_capacity(4 + msg.len());
    b.extend_from_slice(&code.to_be_bytes());
    b.extend_from_slice(&(msg.len() as u16).to_be_bytes());
    b.extend_from_slice(msg);
    encode(ft::ERROR, epoch, request_id, &b)
}

/// Parse the outer frame. Returns the header and body, or the ERROR code to send (5.1, B16).
pub fn parse_frame(msg: &[u8]) -> Result<(Header, &[u8]), u16> {
    if msg.len() < HDR {
        return Err(err::BAD_FRAME);
    }
    let h = Header {
        version: msg[0],
        ftype: msg[1],
        flags: msg[2],
        suite: msg[3],
        epoch: be32(&msg[4..8]),
        body_len: be32(&msg[8..12]),
        request_id: be32(&msg[12..16]),
    };
    if h.version != 1 || h.suite != 1 {
        return Err(err::UNSUPPORTED_VERSION);
    }
    if h.flags != 0 || !known_type(h.ftype) || h.body_len as usize != msg.len() - HDR {
        return Err(err::BAD_FRAME);
    }
    let blen = h.body_len as usize;
    if let Some(f) = fixed_len(h.ftype) {
        if blen != f {
            return Err(err::BAD_FRAME);
        }
    } else if blen > cap_len(h.ftype) {
        return Err(err::FRAME_TOO_LARGE);
    }
    Ok((h, &msg[HDR..]))
}

pub fn be16(b: &[u8]) -> u16 {
    u16::from_be_bytes([b[0], b[1]])
}
pub fn be32(b: &[u8]) -> u32 {
    u32::from_be_bytes(b[0..4].try_into().unwrap())
}
pub fn be64(b: &[u8]) -> u64 {
    u64::from_be_bytes(b[0..8].try_into().unwrap())
}
pub fn a16(b: &[u8]) -> [u8; 16] {
    b[0..16].try_into().unwrap()
}
pub fn a32(b: &[u8]) -> [u8; 32] {
    b[0..32].try_into().unwrap()
}
pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

/// A bounded byte reader; every read past the end is a BAD_FRAME.
pub struct Rd<'a> {
    pub b: &'a [u8],
    pub p: usize,
}
impl<'a> Rd<'a> {
    pub fn new(b: &'a [u8]) -> Self {
        Rd { b, p: 0 }
    }
    pub fn take(&mut self, n: usize) -> Result<&'a [u8], u16> {
        if self.b.len() - self.p < n {
            return Err(err::BAD_FRAME);
        }
        let s = &self.b[self.p..self.p + n];
        self.p += n;
        Ok(s)
    }
    pub fn u8(&mut self) -> Result<u8, u16> {
        Ok(self.take(1)?[0])
    }
    pub fn u16(&mut self) -> Result<u16, u16> {
        Ok(be16(self.take(2)?))
    }
    pub fn u32(&mut self) -> Result<u32, u16> {
        Ok(be32(self.take(4)?))
    }
    pub fn u64(&mut self) -> Result<u64, u16> {
        Ok(be64(self.take(8)?))
    }
    pub fn rest(&self) -> usize {
        self.b.len() - self.p
    }
    pub fn end(&self) -> Result<(), u16> {
        if self.rest() == 0 {
            Ok(())
        } else {
            Err(err::BAD_FRAME)
        }
    }
}

// ---------- CapCert (5.3) ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapCert {
    pub raw: [u8; CERT_LEN],
    pub room_id: [u8; 32],
    pub cap_id: [u8; 16],
    pub subject_pub: [u8; 32],
    pub subject_kx_pub: [u8; 32],
    pub role: u8,
    pub min_epoch: u32,
    pub expires_at: u64,
    pub flags: u8,
    pub issuer_pub: [u8; 32],
}

impl CapCert {
    pub fn parse(b: &[u8]) -> Result<CapCert, u16> {
        if b.len() != CERT_LEN || b[0] != 1 {
            return Err(err::BAD_FRAME);
        }
        let role = b[113];
        if !(1..=4).contains(&role) {
            return Err(err::BAD_FRAME);
        }
        Ok(CapCert {
            raw: b.try_into().unwrap(),
            room_id: a32(&b[1..]),
            cap_id: a16(&b[33..]),
            subject_pub: a32(&b[49..]),
            subject_kx_pub: a32(&b[81..]),
            role,
            min_epoch: be32(&b[114..]),
            expires_at: be64(&b[118..]),
            flags: b[126],
            issuer_pub: a32(&b[127..]),
        })
    }
    pub fn payload(&self) -> &[u8] {
        &self.raw[..CERT_PAYLOAD_LEN]
    }
    pub fn sig(&self) -> &[u8] {
        &self.raw[CERT_PAYLOAD_LEN..]
    }
    pub fn is_link(&self) -> bool {
        self.flags & 1 == 1
    }
}

/// `chain_len u8 (1..2) || certs`. Returns the certs (leaf first) and the bytes consumed.
pub fn parse_chain(r: &mut Rd) -> Result<Vec<CapCert>, u16> {
    let n = r.u8()? as usize;
    if !(1..=2).contains(&n) {
        return Err(err::BAD_FRAME);
    }
    let mut v = Vec::with_capacity(n);
    for _ in 0..n {
        v.push(CapCert::parse(r.take(CERT_LEN)?)?);
    }
    Ok(v)
}

pub fn encode_chain(certs: &[CapCert]) -> Vec<u8> {
    let mut o = vec![certs.len() as u8];
    for c in certs {
        o.extend_from_slice(&c.raw);
    }
    o
}

// ---------- AUTH_RESPONSE (5.6) ----------

pub struct AuthResponse {
    pub chain: Vec<CapCert>,
    pub chain_bytes: Vec<u8>,
    pub proof_sig: [u8; 64],
    pub client_last_epoch: u32,
    pub client_last_seq: u64,
    pub client_last_hash: [u8; 32],
}

pub fn parse_auth_response(b: &[u8]) -> Result<AuthResponse, u16> {
    let mut r = Rd::new(b);
    let chain = parse_chain(&mut r)?;
    let chain_bytes = b[..r.p].to_vec();
    let proof_sig = r.take(64)?.try_into().unwrap();
    let client_last_epoch = r.u32()?;
    let client_last_seq = r.u64()?;
    let client_last_hash = a32(r.take(32)?);
    r.end()?;
    Ok(AuthResponse { chain, chain_bytes, proof_sig, client_last_epoch, client_last_seq, client_last_hash })
}

// ---------- ClientOp (5.7) ----------

#[derive(Debug, Clone)]
pub struct ClientOp<'a> {
    pub op_id: [u8; 16],
    pub cap_id: [u8; 16],
    pub last_seq: u64,
    pub chain16: [u8; 16],
    pub parents: Vec<[u8; 32]>,
    pub nonce: &'a [u8],
    pub ct_tag: &'a [u8],
    pub t_commit: &'a [u8],
    pub sig: [u8; 64],
}

pub fn parse_client_op(b: &[u8]) -> Result<ClientOp<'_>, u16> {
    let mut r = Rd::new(b);
    let op_id = a16(r.take(16)?);
    let cap_id = a16(r.take(16)?);
    let last_seq = r.u64()?;
    let chain16 = a16(r.take(16)?);
    let n = r.u8()? as usize;
    if n > 8 {
        return Err(err::BAD_FRAME);
    }
    let mut parents = Vec::with_capacity(n);
    for _ in 0..n {
        parents.push(a32(r.take(32)?));
    }
    // B28: strictly ascending, no duplicates.
    if parents.windows(2).any(|w| w[0] >= w[1]) {
        return Err(err::BAD_FRAME);
    }
    let nonce = r.take(24)?;
    let ct_len = r.u32()? as usize;
    if ct_len < 16 {
        return Err(err::BAD_FRAME);
    }
    let ct_tag = r.take(ct_len)?;
    let t_commit = r.take(32)?;
    let sig = r.take(64)?.try_into().unwrap();
    r.end()?;
    Ok(ClientOp { op_id, cap_id, last_seq, chain16, parents, nonce, ct_tag, t_commit, sig })
}

impl ClientOp<'_> {
    pub fn aad(&self, ftype: u8, room_id: &[u8; 32], epoch: u32) -> Vec<u8> {
        let mut a = Vec::with_capacity(95 + 32 * self.parents.len());
        a.push(2);
        a.push(ftype);
        a.extend_from_slice(room_id);
        a.extend_from_slice(&epoch.to_be_bytes());
        a.extend_from_slice(&self.op_id);
        a.extend_from_slice(&self.cap_id);
        a.extend_from_slice(&self.last_seq.to_be_bytes());
        a.extend_from_slice(&self.chain16);
        a.push(self.parents.len() as u8);
        for p in &self.parents {
            a.extend_from_slice(p);
        }
        a
    }
    /// "obre1-op-v1" || AAD || SHA256(ct_tag || t_commit)
    pub fn sig_msg(&self, ftype: u8, room_id: &[u8; 32], epoch: u32) -> Vec<u8> {
        let mut m = b"obre1-op-v1".to_vec();
        m.extend_from_slice(&self.aad(ftype, room_id, epoch));
        m.extend_from_slice(&sha256(&[self.ct_tag, self.t_commit]));
        m
    }
}

// ---------- chain and SequencedEntry (5.8) ----------

pub fn chain_hash(prev: &[u8; 32], seq: u64, epoch: u32, entry_type: u8, entry: &[u8]) -> [u8; 32] {
    sha256(&[b"obre1-chain-v1", prev, &seq.to_be_bytes(), &epoch.to_be_bytes(), &[entry_type], &sha256(&[entry])])
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeqEntry {
    pub seq: u64,
    pub prev_chain_hash: [u8; 32],
    pub chain_hash: [u8; 32],
    pub ts_ms: u64,
    pub entry_type: u8,
    pub epoch: u32,
    pub entry: Vec<u8>,
}

impl SeqEntry {
    pub fn encode_into(&self, o: &mut Vec<u8>) {
        o.extend_from_slice(&self.seq.to_be_bytes());
        o.extend_from_slice(&self.prev_chain_hash);
        o.extend_from_slice(&self.chain_hash);
        o.extend_from_slice(&self.ts_ms.to_be_bytes());
        o.push(self.entry_type);
        o.extend_from_slice(&self.epoch.to_be_bytes());
        o.extend_from_slice(&(self.entry.len() as u32).to_be_bytes());
        o.extend_from_slice(&self.entry);
    }
    pub fn encoded_len(&self) -> usize {
        8 + 32 + 32 + 8 + 1 + 4 + 4 + self.entry.len()
    }
    pub fn parse(r: &mut Rd) -> Result<SeqEntry, u16> {
        let seq = r.u64()?;
        let prev_chain_hash = a32(r.take(32)?);
        let chain_hash = a32(r.take(32)?);
        let ts_ms = r.u64()?;
        let entry_type = r.u8()?;
        let epoch = r.u32()?;
        let n = r.u32()? as usize;
        let entry = r.take(n)?.to_vec();
        Ok(SeqEntry { seq, prev_chain_hash, chain_hash, ts_ms, entry_type, epoch, entry })
    }
    /// cap_id of the author for 0x10/0x11 entries.
    pub fn cap_id(&self) -> Option<[u8; 16]> {
        if self.entry_type != ft::EPOCH_ROTATE && self.entry.len() >= 32 {
            Some(a16(&self.entry[16..]))
        } else {
            None
        }
    }
}

pub fn op_batch_bodies(entries: &[SeqEntry]) -> Vec<Vec<u8>> {
    // 1 <= count <= 512 and body <= 8 MiB; one entry larger than that goes alone.
    let mut out = Vec::new();
    let mut cur: Vec<&SeqEntry> = Vec::new();
    let mut cur_len = 4usize;
    let flush = |cur: &mut Vec<&SeqEntry>, out: &mut Vec<Vec<u8>>| {
        if cur.is_empty() {
            return;
        }
        let mut b = (cur.len() as u32).to_be_bytes().to_vec();
        for e in cur.iter() {
            e.encode_into(&mut b);
        }
        out.push(b);
        cur.clear();
    };
    for e in entries {
        let l = e.encoded_len();
        if !cur.is_empty() && (cur.len() >= OP_BATCH_MAX_COUNT || cur_len + l > OP_BATCH_MAX_BODY) {
            flush(&mut cur, &mut out);
            cur_len = 4;
        }
        cur.push(e);
        cur_len += l;
    }
    flush(&mut cur, &mut out);
    out
}

// ---------- EpochRecord (5.10) ----------

#[derive(Debug, Clone)]
pub struct EpochRecord {
    pub room_id: [u8; 32],
    pub new_epoch: u32,
    pub prev_record_hash: [u8; 32],
    pub revoked: Vec<[u8; 16]>,
    pub wrap_caps: Vec<[u8; 16]>,
    pub epoch_key_source: u8,
    pub issuer_pub: [u8; 32],
    pub unsigned_len: usize,
    pub sig: [u8; 64],
    /// `ext` holds TLV 0x01 TRIM (4.6).
    pub trim: bool,
}

pub fn parse_epoch_record(b: &[u8]) -> Result<EpochRecord, u16> {
    let mut r = Rd::new(b);
    if r.u8()? != 1 {
        return Err(err::BAD_FRAME);
    }
    let room_id = a32(r.take(32)?);
    let new_epoch = r.u32()?;
    let prev_record_hash = a32(r.take(32)?);
    let n_rev = r.u16()? as usize;
    if n_rev > 2000 {
        return Err(err::BAD_FRAME);
    }
    let mut revoked = Vec::with_capacity(n_rev);
    for _ in 0..n_rev {
        revoked.push(a16(r.take(16)?));
    }
    let n_wraps = r.u16()? as usize;
    if n_wraps > 2000 {
        return Err(err::BAD_FRAME);
    }
    let mut wrap_caps = Vec::with_capacity(n_wraps);
    for _ in 0..n_wraps {
        let w = r.take(WRAP_LEN)?;
        wrap_caps.push(a16(w));
    }
    r.take(24 + 48)?; // prev_key_box
    let epoch_key_source = r.u8()?;
    if epoch_key_source != 1 {
        return Err(err::BAD_FRAME);
    }
    let ext_len = r.u16()? as usize;
    let ext = r.take(ext_len)?;
    // TLVs must exactly fill ext_len; duplicates rejected.
    let mut er = Rd::new(ext);
    let mut seen = [false; 256];
    while er.rest() > 0 {
        let t = er.u8()?;
        let l = er.u16()? as usize;
        er.take(l)?;
        if seen[t as usize] {
            return Err(err::BAD_FRAME);
        }
        seen[t as usize] = true;
    }
    let issuer_pub = a32(r.take(32)?);
    let unsigned_len = r.p;
    let sig = r.take(64)?.try_into().unwrap();
    r.end()?;
    if revoked.windows(2).any(|w| w[0] >= w[1]) || wrap_caps.windows(2).any(|w| w[0] >= w[1]) {
        return Err(err::BAD_FRAME);
    }
    if wrap_caps.iter().any(|c| revoked.binary_search(c).is_ok()) {
        return Err(err::BAD_FRAME);
    }
    Ok(EpochRecord { room_id, new_epoch, prev_record_hash, revoked, wrap_caps, epoch_key_source, issuer_pub, unsigned_len, sig, trim: seen[1] })
}

// ---------- CheckpointHeader (5.11) ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CkptHeader {
    pub raw: Vec<u8>,
    pub room_id: [u8; 32],
    pub epoch: u32,
    pub checkpoint_id: [u8; 16],
    pub prev_checkpoint_id: [u8; 16],
    pub covers_seq: u64,
    pub covers_chain_hash: [u8; 32],
    pub keyed_state_digest: [u8; 32],
    pub blob_id: [u8; 16],
    pub blob_sha256: [u8; 32],
    pub blob_len: u64,
    pub author_cap_id: [u8; 16],
}

pub fn parse_ckpt_header(b: &[u8]) -> Result<CkptHeader, u16> {
    if b.len() != CKPT_HEADER_LEN || b[0] != 1 {
        return Err(err::BAD_FRAME);
    }
    Ok(CkptHeader {
        raw: b.to_vec(),
        room_id: a32(&b[1..]),
        epoch: be32(&b[33..]),
        checkpoint_id: a16(&b[37..]),
        prev_checkpoint_id: a16(&b[53..]),
        covers_seq: be64(&b[69..]),
        covers_chain_hash: a32(&b[77..]),
        keyed_state_digest: a32(&b[109..]),
        blob_id: a16(&b[141..]),
        blob_sha256: a32(&b[157..]),
        blob_len: be64(&b[189..]),
        author_cap_id: a16(&b[197..]),
    })
}

pub struct Attest {
    pub checkpoint_id: [u8; 16],
    pub digest: [u8; 32],
    pub cap_id: [u8; 16],
    pub sig: [u8; 64],
}
pub fn parse_attest(b: &[u8]) -> Result<Attest, u16> {
    if b.len() != 128 {
        return Err(err::BAD_FRAME);
    }
    Ok(Attest { checkpoint_id: a16(b), digest: a32(&b[16..]), cap_id: a16(&b[48..]), sig: b[64..128].try_into().unwrap() })
}
pub fn attest_msg(label: &[u8], room_id: &[u8; 32], a: &Attest) -> Vec<u8> {
    [label, room_id, &a.checkpoint_id, &a.digest, &a.cap_id].concat()
}

// ---------- StampRecord (5.14) ----------

pub struct Stamp {
    pub device_tag: [u8; 16],
    pub file_tag: [u8; 16],
    pub slot: u8,
}
pub fn parse_stamp(b: &[u8]) -> Result<Stamp, u16> {
    let mut r = Rd::new(b);
    let device_tag = a16(r.take(16)?);
    let file_tag = a16(r.take(16)?);
    let slot = r.u8()?;
    if slot > 3 {
        return Err(err::BAD_FRAME);
    }
    r.take(24)?;
    let n = r.u32()? as usize;
    if n < 16 {
        return Err(err::BAD_FRAME);
    }
    r.take(n)?;
    r.end()?;
    Ok(Stamp { device_tag, file_tag, slot })
}

// ---------- base64url (B26) ----------

pub fn b64e(b: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

/// Strict decoder: no '=', no whitespace, alphabet only, zero trailing bits.
pub fn b64d(s: &str) -> Option<Vec<u8>> {
    use base64::engine::{general_purpose::GeneralPurpose, DecodePaddingMode, GeneralPurposeConfig};
    use base64::Engine;
    const STRICT: GeneralPurpose = GeneralPurpose::new(
        &base64::alphabet::URL_SAFE,
        GeneralPurposeConfig::new().with_encode_padding(false).with_decode_padding_mode(DecodePaddingMode::RequireNone).with_decode_allow_trailing_bits(false),
    );
    if s.bytes().any(|c| !(c.is_ascii_alphanumeric() || c == b'-' || c == b'_')) {
        return None;
    }
    STRICT.decode(s).ok()
}

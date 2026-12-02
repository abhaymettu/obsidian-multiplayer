//! contracts/obre1-vectors.json: every frame, CapCert, chain hash, signature, epoch record and checkpoint
//! header parses and verifies with the relay's own code; every KDF, AEAD, hedged nonce, wrap, stamp and
//! attachment output is rebuilt byte for byte from inputs + fixed seeds (dev-dependencies only, the relay
//! never links an AEAD); relay-side negative cases are rejected with the expected code by a live relay.
mod common;
use aes_gcm::{aead::Aead as _, Aes256Gcm, KeyInit as _};
use chacha20poly1305::{aead::Payload, XChaCha20Poly1305};
use common::*;
use ed25519_dalek::{Signer, SigningKey, VerifyingKey};
use hmac::{Hmac, Mac};
use obre1_relay::wire::{self, ft};
use obre1_relay::{sig, wire::CapCert};
use serde_json::Value;
use sha2::Sha256;
use std::time::Duration;

/// Padme padded length, same construction as packages/core/src/crypto/obre1.ts padmeLen.
fn padme_len(len: usize) -> usize {
    if len == 0 {
        return 0;
    }
    let e = 63 - (len as u64).leading_zeros() as usize;
    let sb = if e == 0 { 0 } else { 64 - (e as u64).leading_zeros() as usize };
    let mask = (1usize << (e - sb)) - 1;
    (len + mask) & !mask
}

fn vectors() -> Value {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../contracts/obre1-vectors.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}
fn at<'a>(v: &'a Value, path: &str) -> &'a Value {
    path.split('.').fold(v, |v, k| match k.parse::<usize>() {
        Ok(i) if v.is_array() => &v[i],
        _ => &v[k],
    })
}
fn hx(v: &Value, path: &str) -> Vec<u8> {
    let s = at(v, path).as_str().unwrap_or_else(|| panic!("{path} missing"));
    hex::decode(s).unwrap_or_else(|_| panic!("{path} not hex"))
}
fn n(v: &Value, path: &str) -> u64 {
    let x = at(v, path);
    x.as_u64().or_else(|| x.as_str().and_then(|s| s.parse().ok())).unwrap_or_else(|| panic!("{path} not a number"))
}
fn fixed(name: &str) -> [u8; 32] {
    sha(&[b"obre1-vector-seed:", name.as_bytes()])
}
fn hm(k: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut m = <Hmac<Sha256> as Mac>::new_from_slice(k).unwrap();
    for p in parts {
        m.update(p);
    }
    m.finalize().into_bytes().into()
}
fn kdf(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let mut o = [0u8; 32];
    hkdf::Hkdf::<Sha256>::new(Some(salt), ikm).expand(info, &mut o).unwrap();
    o
}
fn xchacha(k: &[u8; 32], nonce: &[u8], aad: &[u8], pt: &[u8]) -> Vec<u8> {
    XChaCha20Poly1305::new(k.into()).encrypt(nonce.into(), Payload { msg: pt, aad }).unwrap()
}
fn u32b(x: u32) -> [u8; 4] {
    x.to_be_bytes()
}
fn u64b(x: u64) -> [u8; 8] {
    x.to_be_bytes()
}
fn pad(pt: &[u8], bucket: usize) -> Vec<u8> {
    let mut o = [&u32b(pt.len() as u32)[..], pt, &[0x80]].concat();
    assert!(o.len() <= bucket);
    o.resize(bucket, 0);
    o
}
fn op_bucket(n: usize) -> usize {
    let mut b = 256;
    while 4 + n + 1 > b {
        b *= 2;
    }
    b
}
fn vv(entries: &[(u64, u32)]) -> Vec<u8> {
    let mut e = entries.to_vec();
    e.sort();
    let mut o = u32b(e.len() as u32).to_vec();
    for (p, c) in e {
        o.extend_from_slice(&u64b(p));
        o.extend_from_slice(&u32b(c));
    }
    o
}
fn h64(b: &[u8]) -> u64 {
    let mut d = *blake3::hash(b).as_bytes();
    d[0] &= 0x7f;
    u64::from_be_bytes(d[..8].try_into().unwrap())
}
fn pubk(seed: &[u8; 32]) -> [u8; 32] {
    SigningKey::from_bytes(seed).verifying_key().to_bytes()
}
fn x_pub(sk: &[u8; 32]) -> [u8; 32] {
    x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(*sk)).to_bytes()
}
fn a32(b: &[u8]) -> [u8; 32] {
    b[..32].try_into().unwrap()
}

/// Everything the generator derives, rebuilt here.
struct K {
    room: [u8; 32],
    admin: [u8; 32],
    bob: [u8; 32],
    bob_cap: [u8; 16],
    link_cap: [u8; 16],
    k0: [[u8; 32]; 5],
    k1: [[u8; 32]; 5],
    k_nonce: [u8; 32],
    doc: [u8; 16],
    link_seed: [u8; 32],
}
const SUBS: [&str; 5] = ["obre1-op-aead-v1", "obre1-ctx-commit-v1", "obre1-ephem-aead-v1", "obre1-meta-aead-v1", "obre1-comment-aead-v1"];
const SUB_NAMES: [&str; 5] = ["K_op", "K_commit", "K_ephem", "K_meta", "K_comment"];
fn keys() -> K {
    let k_root = fixed("K_root");
    let room = hm(&k_root, &[b"obre1-room-id-v1"]);
    let k_e0 = kdf(&k_root, &room, b"obre1-epoch-0-v1");
    let sub = |ke: &[u8; 32], e: u32| SUBS.map(|info| kdf(ke, &[&room[..], &u32b(e)].concat(), info.as_bytes()));
    K {
        room,
        admin: fixed("admin.ed25519"),
        bob: fixed("bob.ed25519"),
        bob_cap: fixed("cap_id.bob")[..16].try_into().unwrap(),
        link_cap: fixed("cap_id.link_read")[..16].try_into().unwrap(),
        k0: sub(&k_e0, 0),
        k1: sub(&fixed("K_epoch1"), 1),
        k_nonce: kdf(&fixed("device_nonce_secret.alice"), &room, b"obre1-nonce-key-v1"),
        doc: fixed("doc_id.spec_md")[..16].try_into().unwrap(),
        link_seed: fixed("link_read_seed"),
    }
}

#[test]
fn seeds_kdf_padding_identities() {
    let v = vectors();
    let k = keys();
    for (name, val) in at(&v, "fixed_seeds").as_object().unwrap() {
        assert_eq!(hex::decode(val.as_str().unwrap()).unwrap(), fixed(name), "fixed_seeds.{name}");
    }
    assert_eq!(hx(&v, "kdf.room_id"), k.room);
    assert_eq!(at(&v, "kdf.room_id_b64u").as_str().unwrap(), b64u(&k.room));
    assert_eq!(hx(&v, "kdf.K_epoch0"), kdf(&fixed("K_root"), &k.room, b"obre1-epoch-0-v1"));
    for i in 0..5 {
        assert_eq!(hx(&v, &format!("kdf.epoch0.{}", SUB_NAMES[i])), k.k0[i], "epoch0 {}", SUB_NAMES[i]);
        assert_eq!(hx(&v, &format!("kdf.epoch1.{}", SUB_NAMES[i])), k.k1[i], "epoch1 {}", SUB_NAMES[i]);
    }
    assert_eq!(hx(&v, "kdf.K_nonce"), k.k_nonce);
    for (len, b) in at(&v, "padding.op_bucket_for_len").as_object().unwrap() {
        assert_eq!(op_bucket(len.parse().unwrap()) as u64, b.as_u64().unwrap());
    }
    assert_eq!(hx(&v, "padding.pad_hello_256_prefix_hex"), pad(b"hello", 256)[..12]);
    assert_eq!(hx(&v, "identities.admin_pub"), pubk(&k.admin));
    assert_eq!(hx(&v, "identities.bob_pub"), pubk(&k.bob));
    assert_eq!(hx(&v, "identities.bob_kx_pub"), x_pub(&fixed("bob.x25519")));
    let lss = kdf(&k.link_seed, &[], b"obre1-link-sign-v1");
    let lkx = kdf(&k.link_seed, &[], b"obre1-link-kx-v1");
    assert_eq!(hx(&v, "identities.link_sign_seed"), lss);
    assert_eq!(hx(&v, "identities.link_pub"), pubk(&lss));
    assert_eq!(hx(&v, "identities.link_kx_priv"), lkx);
    assert_eq!(hx(&v, "identities.link_kx_pub"), x_pub(&lkx));
    assert_eq!(hx(&v, "inputs.bob_cap_id"), k.bob_cap);
    assert_eq!(hx(&v, "inputs.link_cap_id"), k.link_cap);
    assert_eq!(hx(&v, "inputs.doc_id"), k.doc);
    assert_eq!(hx(&v, "inputs.CEK"), fixed("attach.cek"));
    assert_eq!(hx(&v, "capcert.carol_pub"), pubk(&fixed("carol.ed25519")));
    assert_eq!(hx(&v, "capcert.dave_pub"), pubk(&fixed("dave.ed25519")));
    assert_eq!(hx(&v, "capcert.admin_kx_pub"), x_pub(&fixed("admin.x25519")));
}

fn cert_payload(k: &K, cap: &[u8], subject: &[u8; 32], kx: &[u8; 32], role: u8, flags: u8, issuer: &[u8; 32]) -> Vec<u8> {
    [&[1u8][..], &k.room, cap, subject, kx, &[role], &u32b(0), &u64b(0), &[flags], issuer].concat()
}
fn sign(seed: &[u8; 32], m: &[&[u8]]) -> [u8; 64] {
    SigningKey::from_bytes(seed).sign(&m.concat()).to_bytes()
}

#[test]
fn capcerts_chains_and_auth() {
    let v = vectors();
    let k = keys();
    let apub = pubk(&k.admin);
    let bob_p = cert_payload(&k, &k.bob_cap, &pubk(&k.bob), &x_pub(&fixed("bob.x25519")), 3, 0, &apub);
    assert_eq!(hx(&v, "capcert.bob_payload"), bob_p);
    assert_eq!(n(&v, "capcert.bob_payload_len"), 159);
    let bob_cert = hx(&v, "capcert.bob_cert");
    assert_eq!(bob_cert, [&bob_p[..], &sign(&k.admin, &[b"obre1-cap-v1", &bob_p])].concat());
    assert_eq!(n(&v, "capcert.bob_cert_len"), 223);
    let c = CapCert::parse(&bob_cert).unwrap();
    assert_eq!((c.room_id, c.cap_id, c.role, c.flags, c.issuer_pub, c.min_epoch, c.expires_at), (k.room, k.bob_cap, 3, 0, apub, 0, 0));
    assert!(sig::verify_cert(&c));
    let link = CapCert::parse(&hx(&v, "capcert.link_cert")).unwrap();
    assert_eq!((link.role, link.flags, link.is_link(), link.cap_id), (1, 1, true, k.link_cap));
    assert!(sig::verify_cert(&link));
    let admin = CapCert::parse(&hx(&v, "capcert.admin_cert_self_issued")).unwrap();
    assert_eq!((admin.role, admin.subject_pub, admin.issuer_pub), (4, apub, apub));
    assert_eq!(hx(&v, "capcert.admin_cap_id"), admin.cap_id);
    assert!(sig::verify_cert(&admin));
    // Chains through the relay's validator.
    let chain_of = |b: &[u8]| wire::parse_chain(&mut wire::Rd::new(b)).unwrap();
    let dave = chain_of(&hx(&v, "capcert.delegated_chain_dave"));
    let leaf = sig::validate_chain(&dave, &k.room, &apub, |_| false).unwrap();
    assert_eq!((leaf.role, leaf.subject_pub), (3, pubk(&fixed("dave.ed25519"))));
    for c in [&bob_cert[..], &hx(&v, "capcert.link_cert"), &hx(&v, "capcert.admin_cert_self_issued")] {
        assert!(sig::validate_chain(&[CapCert::parse(c).unwrap()], &k.room, &apub, |_| false).is_ok());
    }
    // NEG-07: mallory's self-signed leaf under carol's valid ADMIN cert.
    assert_eq!(sig::validate_chain(&chain_of(&hx(&v, "negative_bytes.NEG-07_chain")), &k.room, &apub, |_| false).err(), Some(2));
    // NEG-05: role 3 -> 4 with the signature unchanged.
    let mut raised = bob_cert.clone();
    raised[113] = 4;
    assert_eq!(sig::validate_chain(&[CapCert::parse(&raised).unwrap()], &k.room, &apub, |_| false).err(), Some(2));
    // Revoked cap: 7.
    assert_eq!(sig::validate_chain(&[c.clone()], &k.room, &apub, |x| *x == k.bob_cap).err(), Some(7));
    // AUTH frames.
    let nonce = fixed("auth.challenge_nonce");
    assert_eq!(hx(&v, "auth.challenge_nonce"), nonce);
    let ch_body = [&nonce[..], &u32b(0), &u64b(0), &[0; 32], &[0; 16], &u64b(0), &apub].concat();
    assert_eq!(hx(&v, "auth.challenge_frame"), wire::encode(ft::AUTH_CHALLENGE, 0, 0, &ch_body));
    let proof = sign(&k.bob, &[b"obre1-auth-v1", &k.room, &nonce, &u32b(0)]);
    assert_eq!(hx(&v, "auth.proof_sig"), proof);
    for (frame, signer) in [("auth.response_frame", pubk(&k.bob)), ("capcert.dave_auth_response_frame", pubk(&fixed("dave.ed25519")))] {
        let f = hx(&v, frame);
        let (h, body) = wire::parse_frame(&f).unwrap();
        assert_eq!(h.ftype, ft::AUTH_RESPONSE);
        let ar = wire::parse_auth_response(body).unwrap();
        let leaf = sig::validate_chain(&ar.chain, &k.room, &apub, |_| false).unwrap();
        assert_eq!(leaf.subject_pub, signer);
        assert!(sig::verify(&signer, &[&b"obre1-auth-v1"[..], &k.room, &nonce, &u32b(0)].concat(), &ar.proof_sig));
        assert_eq!((ar.client_last_epoch, ar.client_last_seq, ar.client_last_hash), (0, 0, [0; 32]));
    }
    assert_eq!(hx(&v, "capcert.dave_auth_proof"), sign(&fixed("dave.ed25519"), &[b"obre1-auth-v1", &k.room, &nonce, &u32b(0)]));
    let rc = hx(&v, "room_create.body");
    assert_eq!(rc, [&k.room[..], &apub, &sign(&k.admin, &[b"obre1-room-create-v1", &k.room, &apub])].concat());
}

struct Op {
    body: Vec<u8>,
}
fn build_op(v: &Value, k: &K, i: usize, ctr: u64, parents: &[[u8; 32]], update: &[u8]) -> Op {
    let plain = [&k.doc[..], &[1], update].concat();
    let padded = pad(&plain, op_bucket(plain.len()));
    let rand32 = fixed(&format!("rand.op{}", i + 1));
    let nonce = &hm(&k.k_nonce, &[b"obre1-nonce-v1", &rand32, &u64b(ctr), &u32b(0), &[ft::OP_DELTA], &sha(&[&padded])])[..24];
    let op_id: [u8; 16] = fixed(&format!("op_id.{}", i + 1))[..16].try_into().unwrap();
    let mut aad = [&[2u8, ft::OP_DELTA][..], &k.room, &u32b(0), &op_id, &k.bob_cap, &0u64.to_be_bytes(), &[0u8; 16], &[parents.len() as u8]].concat();
    for p in parents {
        aad.extend_from_slice(p);
    }
    let ct = xchacha(&k.k0[0], nonce, &aad, &padded);
    let tag = &ct[ct.len() - 16..];
    let t_commit = hm(&k.k0[1], &[b"obre1-ctx-v1", nonce, &u32b(aad.len() as u32), &aad, tag]);
    let s = sign(&k.bob, &[b"obre1-op-v1", &aad, &sha(&[&ct, &t_commit])]);
    let p = format!("op_delta.{i}");
    assert_eq!(n(v, &format!("{p}.padded_len")) as usize, padded.len());
    assert_eq!(hx(v, &format!("{p}.nonce")), nonce);
    assert_eq!(hx(v, &format!("{p}.aad")), aad);
    assert_eq!(hx(v, &format!("{p}.ct_with_tag")), ct);
    assert_eq!(hx(v, &format!("{p}.t_commit")), t_commit);
    assert_eq!(hx(v, &format!("{p}.author_sig")), s);
    let mut body = [&op_id[..], &k.bob_cap, &0u64.to_be_bytes(), &[0u8; 16], &[parents.len() as u8]].concat();
    for q in parents {
        body.extend_from_slice(q);
    }
    body.extend_from_slice(&[nonce, &u32b(ct.len() as u32), &ct, &t_commit, &s].concat());
    assert_eq!(hx(v, &format!("{p}.body")), body);
    assert_eq!(hx(v, &format!("{p}.op_hash")), sha(&[&body]));
    assert_eq!(hx(v, &format!("{p}.frame")), wire::encode(ft::OP_DELTA, 0, 100 + i as u32, &body));
    // The relay's parse and signature check agree.
    let op = wire::parse_client_op(&body).unwrap();
    assert_eq!(op.aad(ft::OP_DELTA, &k.room, 0), aad);
    assert!(sig::verify(&pubk(&k.bob), &op.sig_msg(ft::OP_DELTA, &k.room, 0), &op.sig));
    Op { body }
}

#[test]
fn ops_chain_ephemeral_hedged_nonces() {
    let v = vectors();
    let k = keys();
    let op1 = build_op(&v, &k, 0, 0, &[], at(&v, "literals.loro_update_1").as_str().unwrap().as_bytes());
    let op1_hash = sha(&[&op1.body]);
    let op2 = build_op(&v, &k, 1, 1, &[op1_hash], at(&v, "literals.loro_update_2").as_str().unwrap().as_bytes());
    let z = [0u8; 32];
    let c1 = wire::chain_hash(&z, 1, 0, ft::OP_DELTA, &op1.body);
    let c2 = wire::chain_hash(&c1, 2, 0, ft::OP_DELTA, &op2.body);
    assert_eq!(hx(&v, "chain.c1"), c1);
    assert_eq!(hx(&v, "chain.c2"), c2);
    // NEG-03: seq 3 instead of 2 gives another hash.
    assert_ne!(wire::chain_hash(&c1, 3, 0, ft::OP_DELTA, &op2.body), c2);
    let ts = [1764460800000u64, 1764460800500, 1764460801000];
    let e1 = wire::SeqEntry { seq: 1, prev_chain_hash: z, chain_hash: c1, ts_ms: ts[0], entry_type: ft::OP_DELTA, epoch: 0, entry: op1.body.clone() };
    let e2 = wire::SeqEntry { seq: 2, prev_chain_hash: c1, chain_hash: c2, ts_ms: ts[1], entry_type: ft::OP_DELTA, epoch: 0, entry: op2.body.clone() };
    let bodies = wire::op_batch_bodies(&[e1.clone(), e2.clone()]);
    assert_eq!(bodies.len(), 1);
    assert_eq!(hx(&v, "chain.op_batch_frame"), wire::encode(ft::OP_BATCH, 0, 0, &bodies[0]));
    assert_eq!(batch_entries(&bodies[0]), vec![e1, e2]);
    // EPOCH_ROTATE chain entry (B3).
    let rec = hx(&v, "epoch_rotate.record");
    let c3 = wire::chain_hash(&c2, 3, 1, ft::EPOCH_ROTATE, &rec);
    assert_eq!(hx(&v, "chain.c3_epoch_rotate"), c3);
    let e3 = wire::SeqEntry { seq: 3, prev_chain_hash: c2, chain_hash: c3, ts_ms: ts[2], entry_type: ft::EPOCH_ROTATE, epoch: 1, entry: rec };
    let mut b = vec![];
    e3.encode_into(&mut b);
    assert_eq!(hx(&v, "chain.op_fanout_rotate_frame"), wire::encode(ft::OP_FANOUT, 1, 0, &b));
    // EPHEMERAL (5.9).
    let color = sha(&[&k.bob_cap])[0] % 8;
    assert_eq!(n(&v, "literals.ephemeral.color_idx"), color as u64);
    let plain = [&[color, color, 0][..], b"BOB", &[3], b"Bob", &k.doc, &u64b(7), &u32b(4), &[0], &u64b(7), &u32b(4), &5000u16.to_be_bytes(), &u64b(2), &c2[..16]].concat();
    assert_eq!(hx(&v, "ephemeral.plaintext"), plain);
    let padded = pad(&plain, 128);
    let nonce = &hm(&k.k_nonce, &[b"obre1-nonce-v1", &fixed("rand.eph1"), &u64b(2), &u32b(0), &[ft::EPHEMERAL], &sha(&[&padded])])[..24];
    assert_eq!(hx(&v, "ephemeral.nonce"), nonce);
    let aad = [&[1u8, ft::EPHEMERAL][..], &k.room, &u32b(0), &k.bob_cap].concat();
    assert_eq!(hx(&v, "ephemeral.aad"), aad);
    let body = [&k.bob_cap[..], nonce, &xchacha(&k.k0[2], nonce, &aad, &padded)].concat();
    assert_eq!(body.len(), 184);
    assert_eq!(hx(&v, "ephemeral.body"), body);
    assert_eq!(hx(&v, "ephemeral.frame"), wire::encode(ft::EPHEMERAL, 0, 0, &body));
    // Every hedged nonce from its logged inputs.
    for e in at(&v, "hedged_nonce").as_array().unwrap() {
        let rand32 = hex::decode(e["rand32"].as_str().unwrap()).unwrap();
        let pt = hex::decode(e["pt_sha256"].as_str().unwrap()).unwrap();
        let got = &hm(&k.k_nonce, &[b"obre1-nonce-v1", &rand32, &u64b(e["ctr"].as_u64().unwrap()), &u32b(e["epoch"].as_u64().unwrap() as u32), &[e["frame_type"].as_u64().unwrap() as u8], &pt])[..24];
        assert_eq!(hex::decode(e["nonce"].as_str().unwrap()).unwrap(), got);
    }
    assert_eq!(at(&v, "hedged_nonce").as_array().unwrap().len(), 4);
}

#[test]
fn epoch_rotate_wraps_and_neg12() {
    let v = vectors();
    let k = keys();
    let k_e1 = fixed("K_epoch1");
    let lkx = kdf(&k.link_seed, &[], b"obre1-link-kx-v1");
    let mut entries = vec![];
    for (who, cap, kx_pub) in [("bob", k.bob_cap, x_pub(&fixed("bob.x25519"))), ("link", k.link_cap, x_pub(&lkx))] {
        let eph = fixed(&format!("wrap.eph.{who}"));
        let eph_pub = x_pub(&eph);
        let ss = x25519_dalek::StaticSecret::from(eph).diffie_hellman(&x25519_dalek::PublicKey::from(kx_pub));
        let wk = kdf(ss.as_bytes(), &[&k.room[..], &u32b(1)].concat(), &[&b"obre1-wrap-v1"[..], &eph_pub, &kx_pub, &cap].concat());
        let nonce = &fixed(&format!("wrap.nonce.{who}"))[..24];
        let ct = xchacha(&wk, nonce, &[&b"obre1-wrap-aad-v1"[..], &k.room, &u32b(1), &cap].concat(), &k_e1);
        let entry = [&cap[..], &eph_pub, nonce, &ct].concat();
        assert_eq!(entry.len(), wire::WRAP_LEN);
        assert_eq!(hx(&v, &format!("epoch_rotate.wrap_key_{who}")), wk);
        assert_eq!(hx(&v, &format!("epoch_rotate.wrap_entry_{who}")), entry);
        assert_eq!(hx(&v, &format!("epoch_rotate.wrap_nonce_{who}")), nonce);
        entries.push(entry);
    }
    entries.sort_by(|a, b| a[..16].cmp(&b[..16]));
    let pk_nonce = &fixed("prevkey.nonce")[..24];
    let k_e0 = kdf(&fixed("K_root"), &k.room, b"obre1-epoch-0-v1");
    let prev_box = [pk_nonce, &xchacha(&k.k1[3], pk_nonce, &[&b"obre1-prevkey-v1"[..], &k.room, &u32b(1)].concat(), &k_e0)].concat();
    assert_eq!(hx(&v, "epoch_rotate.prev_key_box"), prev_box);
    let apub = pubk(&k.admin);
    let unsigned = [&[1u8][..], &k.room, &u32b(1), &[0; 32], &0u16.to_be_bytes(), &2u16.to_be_bytes(), &entries.concat(), &prev_box, &[1], &0u16.to_be_bytes(), &apub].concat();
    let rec = [&unsigned[..], &sign(&k.admin, &[b"obre1-epoch-v1", &unsigned])].concat();
    assert_eq!(hx(&v, "epoch_rotate.record"), rec);
    assert_eq!(n(&v, "epoch_rotate.record_len") as usize, rec.len());
    assert_eq!(hx(&v, "epoch_rotate.record_hash"), sha(&[&rec]));
    assert_eq!(hx(&v, "epoch_rotate.frame"), wire::encode(ft::EPOCH_ROTATE, 1, 0, &rec));
    let er = wire::parse_epoch_record(&rec).unwrap();
    let mut caps = vec![k.bob_cap, k.link_cap];
    caps.sort();
    assert_eq!((er.new_epoch, er.revoked.len(), er.wrap_caps.clone(), er.issuer_pub, er.epoch_key_source), (1, 0, caps, apub, 1));
    assert!(sig::verify(&apub, &[&b"obre1-epoch-v1"[..], &rec[..er.unsigned_len]].concat(), &er.sig));
    // NEG-06: last signature byte replaced.
    let mut bad = rec.clone();
    *bad.last_mut().unwrap() ^= 0xff;
    let bad_r = wire::parse_epoch_record(&bad).unwrap();
    assert!(!sig::verify(&apub, &[&b"obre1-epoch-v1"[..], &bad[..bad_r.unsigned_len]].concat(), &bad_r.sig));
    // NEG-12: eph_pub of zeros gives an all-zero (non-contributory) shared secret.
    let w = hx(&v, "negative_bytes.NEG-12_wrap_entry");
    let ss = x25519_dalek::StaticSecret::from(fixed("bob.x25519")).diffie_hellman(&x25519_dalek::PublicKey::from(a32(&w[16..48])));
    assert!(!ss.was_contributory() && ss.as_bytes() == &[0u8; 32]);
}

#[test]
fn checkpoint_attachment_fragment_peers_stamp() {
    let v = vectors();
    let k = keys();
    let (ck_id, blob_id) = (&fixed("ckpt.1")[..16], &fixed("ckpt.blob.1")[..16]);
    let fp = sha(&[b"obre1-state-v1", &u32b(1), &k.doc, &vv(&[(7, 12), (3, 4)])]);
    assert_eq!(hx(&v, "checkpoint.fingerprint"), fp);
    let digest = hm(&k.k0[1], &[b"obre1-digest-v1", &fp]);
    assert_eq!(hx(&v, "checkpoint.keyed_state_digest"), digest);
    let snap = b"loro-snapshot-placeholder";
    let bundle = [&u32b(1)[..], &k.doc, &u32b(snap.len() as u32), snap].concat();
    let padded = pad(&bundle, (4 + bundle.len() + 1).div_ceil(4096) * 4096);
    let nonce = &fixed("ckpt.nonce")[..24];
    assert_eq!(hx(&v, "checkpoint.nonce"), nonce);
    let aad = [&b"obre1-ckpt-blob-v1"[..], &k.room, &u32b(0), ck_id].concat();
    let ct = xchacha(&k.k0[0], nonce, &aad, &padded);
    let commit = hm(&k.k0[1], &[b"obre1-ctx-v1", nonce, &u32b(aad.len() as u32), &aad, &ct[ct.len() - 16..]]);
    let blob = [nonce, &ct, &commit].concat();
    assert_eq!(hx(&v, "checkpoint.blob"), blob);
    assert_eq!(hx(&v, "checkpoint.blob_sha256"), sha(&[&blob]));
    let c2 = hx(&v, "chain.c2");
    let header = [&[1u8][..], &k.room, &u32b(0), ck_id, &[0; 16], &u64b(2), &c2, &digest, blob_id, &sha(&[&blob]), &u64b(blob.len() as u64), &k.bob_cap].concat();
    assert_eq!(hx(&v, "checkpoint.header"), header);
    assert_eq!(n(&v, "checkpoint.header_len"), 213);
    let h = wire::parse_ckpt_header(&header).unwrap();
    assert_eq!((h.covers_seq, h.covers_chain_hash.to_vec(), h.author_cap_id, h.blob_len), (2, c2.clone(), k.bob_cap, blob.len() as u64));
    let ck_sig = sign(&k.bob, &[b"obre1-ckpt-v1", &header]);
    assert_eq!(hx(&v, "checkpoint.author_sig"), ck_sig);
    let admin_cap = hx(&v, "capcert.admin_cap_id");
    assert_eq!(hx(&v, "checkpoint.attest_sig_admin"), sign(&k.admin, &[b"obre1-attest-v1", &k.room, ck_id, &digest, &admin_cap]));
    assert_eq!(hx(&v, "checkpoint.dispute_sig_bob"), sign(&k.bob, &[b"obre1-dispute-v1", &k.room, ck_id, &digest, &k.bob_cap]));
    let att = wire::parse_attest(&hx(&v, "checkpoint.attest_body")).unwrap();
    assert!(sig::verify(&pubk(&k.admin), &wire::attest_msg(b"obre1-attest-v1", &k.room, &att), &att.sig));
    // Attachment chunk 0 (AES-256-GCM).
    let plain: Vec<u8> = (0..5000u32).map(|i| (i & 0xff) as u8).collect();
    let mut ap = plain.clone();
    ap.push(0x80);
    ap.resize(padme_len(5001), 0);
    assert_eq!(n(&v, "attachment.padded_len") as usize, ap.len());
    let anonce = [&[0u8; 4][..], &u64b(0)].concat();
    let abid = &fixed("attach.blob_id")[..16];
    let aaad = [&b"obre1-blob-v1"[..], &k.room, abid, &u64b(0), &[1]].concat();
    assert_eq!(hx(&v, "attachment.nonce0"), anonce);
    assert_eq!(hx(&v, "attachment.aad0"), aaad);
    let act = Aes256Gcm::new(&fixed("attach.cek").into()).encrypt(anonce[..].into(), aes_gcm::aead::Payload { msg: &ap, aad: &aaad }).unwrap();
    assert_eq!(n(&v, "attachment.chunk0_ct_len") as usize, act.len());
    assert_eq!(hx(&v, "attachment.chunk0_ct_sha256"), sha(&[&act]));
    assert_eq!(hx(&v, "attachment.ciphertext_root_hash"), sha(&[&act]));
    assert_eq!(hx(&v, "attachment.dedup_key"), blake3::keyed_hash(&fixed("K_dedup"), &plain).as_bytes());
    assert_eq!(hx(&v, "attachment.blob_id"), abid);
    // Share-link fragment (5.13).
    let link_cert = hx(&v, "capcert.link_cert");
    let fb = [&[1u8][..], &u32b(1), &fixed("K_epoch1"), &k.link_seed, &pubk(&k.admin), &[1], &link_cert].concat();
    assert_eq!(n(&v, "fragment.bytes_len") as usize, fb.len());
    let frag = format!("v1.{}", b64u(&fb));
    assert_eq!(at(&v, "fragment.fragment").as_str().unwrap(), frag);
    assert_eq!(at(&v, "fragment.url").as_str().unwrap(), format!("https://mp-share.abhaymettu.com/r/{}#{frag}", b64u(&k.room)));
    // Deterministic peer ids (BLAKE3, top bit cleared).
    let disk = hx(&v, "peer_ids.disk_bytes_hex");
    assert_eq!(hx(&v, "peer_ids.H_disk_blake3"), blake3::hash(&disk).as_bytes());
    let ingest = h64(&[&b"obmp-ingest-v1"[..], &k.doc, &vv(&[(7, 12)]), blake3::hash(&disk).as_bytes(), &1u16.to_be_bytes()].concat());
    let repair = h64(&[&b"obmp-repair-v1"[..], &k.doc, &vv(&[(ingest, 3)]), &vv(&[(7, 12), (9, 2)])].concat());
    let redelete = h64(&[&b"obmp-redelete-v1"[..], &k.doc, &u64b(repair), &u32b(0), &u64b(9), &u32b(2)].concat());
    assert_eq!((n(&v, "peer_ids.ingest_peer"), n(&v, "peer_ids.repair_peer"), n(&v, "peer_ids.redelete_peer")), (ingest, repair, redelete));
    let stamp_full = blake3::hash(&disk);
    let stamp_hash = &stamp_full.as_bytes()[..16];
    assert_eq!(hx(&v, "peer_ids.stamp_hash128"), stamp_hash);
    let file_tag = &hm(&fixed("K_dedup"), &[b"obre1-file-tag-v1", &k.doc])[..16];
    assert_eq!(hx(&v, "peer_ids.file_tag"), file_tag);
    // StampRecord (5.14).
    let dt = &fixed("device_tag.alice")[..16];
    assert_eq!(hx(&v, "stamp.device_tag"), dt);
    let sp = [&k.doc[..], stamp_hash, &vv(&[(7, 12)])].concat();
    assert_eq!(hx(&v, "stamp.plaintext"), sp);
    let sn = &hm(&k.k_nonce, &[b"obre1-nonce-v1", &fixed("rand.stamp1"), &u64b(3), &u32b(0), &[ft::STAMP_PUT], &sha(&[&sp])])[..24];
    assert_eq!(hx(&v, "stamp.nonce"), sn);
    let saad = [&b"obre1-stamp-v1"[..], &k.room, &u32b(0), dt, file_tag, &[0]].concat();
    assert_eq!(hx(&v, "stamp.aad"), saad);
    let sct = xchacha(&k.k0[3], sn, &saad, &sp);
    let rec = [dt, file_tag, &[0], sn, &u32b(sct.len() as u32), &sct].concat();
    assert_eq!(hx(&v, "stamp.record"), rec);
    assert_eq!(hx(&v, "stamp.frame"), wire::encode(ft::STAMP_PUT, 0, 0, &rec));
    let st = wire::parse_stamp(&rec).unwrap();
    assert_eq!((st.device_tag.to_vec(), st.file_tag.to_vec(), st.slot), (dt.to_vec(), file_tag.to_vec(), 0));
}

#[test]
fn all_17_frames_parse_and_reencode() {
    let v = vectors();
    let k = keys();
    let fr = at(&v, "frames").as_object().unwrap();
    assert_eq!(fr.len(), 17, "17 named frames");
    let c1 = hx(&v, "chain.c1");
    let c2 = hx(&v, "chain.c2");
    let ck_id = &fixed("ckpt.1")[..16];
    let mut seen = 0;
    for (name, hexs) in fr {
        let b = hex::decode(hexs.as_str().unwrap()).unwrap();
        let (h, body) = wire::parse_frame(&b).unwrap_or_else(|c| panic!("{name}: ERROR {c}"));
        assert_eq!(wire::encode(h.ftype, h.epoch, h.request_id, body), b, "{name} re-encode");
        assert_eq!(h.epoch, 0, "{name} header epoch");
        match name.as_str() {
            "AUTH_OK" => assert_eq!(body, [&u32b(7)[..], &[3, 1]].concat()),
            "PING" | "PONG" => assert_eq!(body, hex::decode("0102030405060708").unwrap()),
            "ERROR_denied" => {
                assert_eq!(h.request_id, 100);
                assert_eq!(b, wire::error_frame(1, 0, 100), "relay's ERROR 1 frame");
            }
            "SYNC_REQ_from0" => assert_eq!(body, [0u8; 40]),
            "SYNC_CHECKPOINT" => {
                assert_eq!(body[0], 2);
                let hd = wire::parse_ckpt_header(&body[1..214]).unwrap();
                assert_eq!(hd.covers_seq, 2);
                assert!(sig::verify(&pubk(&k.bob), &[&b"obre1-ckpt-v1"[..], &body[1..214]].concat(), body[214..].try_into().unwrap()));
            }
            "SYNC_DONE" => assert_eq!(body, [&u64b(2)[..], &c2].concat()),
            "CAP_CERTS" => assert_eq!(cap_cert_ids(body), vec![k.bob_cap, k.link_cap]),
            "OP_ACK_1" => {
                assert_eq!(h.request_id, 100);
                assert_eq!(body, [&fixed("op_id.1")[..16], &u64b(1), &c1].concat());
            }
            "OP_FANOUT_2" => {
                let e = fanout_entry(body);
                assert_eq!((e.seq, e.prev_chain_hash.to_vec(), e.chain_hash.to_vec(), e.ts_ms, e.entry_type, e.epoch), (2, c1.clone(), c2.clone(), 1764460800500, ft::OP_DELTA, 0));
                assert_eq!(e.entry, hx(&v, "op_delta.1.body"));
            }
            "CAP_QUERY_bob" => assert_eq!(body, [&1u16.to_be_bytes()[..], &k.bob_cap].concat()),
            "CAP_QUERY_all" => assert_eq!(body, [0, 0]),
            "CHECKPOINT_COMMIT" => assert_eq!(body, [hx(&v, "checkpoint.header"), hx(&v, "checkpoint.author_sig")].concat()),
            "CHECKPOINT_ATTEST_admin" | "CHECKPOINT_DISPUTE_bob" => {
                let a = wire::parse_attest(body).unwrap();
                let (label, signer): (&[u8], _) = if h.ftype == ft::CHECKPOINT_ATTEST { (b"obre1-attest-v1", pubk(&k.admin)) } else { (b"obre1-dispute-v1", pubk(&k.bob)) };
                assert!(sig::verify(&signer, &wire::attest_msg(label, &k.room, &a), &a.sig), "{name}");
                assert_eq!(a.digest.to_vec(), hx(&v, "checkpoint.keyed_state_digest"));
            }
            "CHECKPOINT_STATUS_verified" => assert_eq!(body, [ck_id, &[2]].concat()),
            "STAMP_FANOUT" => assert_eq!(body, hx(&v, "stamp.record")),
            other => panic!("unexpected frame vector {other}"),
        }
        seen += 1;
    }
    assert_eq!(seen, 17);
    // plain-9 pair: the CAP_QUERY and its CAP_CERTS reply share a nonzero request_id.
    let q = hx(&v, "frames_request_id.CAP_QUERY_bob_req42");
    let c = hx(&v, "frames_request_id.CAP_CERTS_reply_req42");
    let ((hq, bq), (hc, bc)) = (wire::parse_frame(&q).unwrap(), wire::parse_frame(&c).unwrap());
    assert_eq!((hq.ftype, hq.request_id, hc.ftype, hc.request_id), (ft::CAP_QUERY, 42, ft::CAP_CERTS, 42));
    assert_eq!(bq, [&1u16.to_be_bytes()[..], &k.bob_cap].concat());
    assert_eq!(cap_cert_ids(bc), vec![k.bob_cap]);
    // And the chain section's OP_BATCH frame.
    let ob = hx(&v, "chain.op_batch_frame");
    let (h, body) = wire::parse_frame(&ob).unwrap();
    assert_eq!(wire::encode(h.ftype, h.epoch, h.request_id, body), ob);
    assert_eq!(batch_entries(body).len(), 2);
}

#[test]
fn signature_negatives_09_10_11() {
    let v = vectors();
    for id in ["NEG-09", "NEG-10", "NEG-11"] {
        let p = format!("negative_bytes.{id}");
        let (pk, s, m) = (a32(&hx(&v, &format!("{p}.pub"))), hx(&v, &format!("{p}.sig")), hx(&v, &format!("{p}.msg")));
        let s: [u8; 64] = s.try_into().unwrap();
        assert!(!sig::verify(&pk, &m, &s), "{id} relay verify");
        if let Ok(vk) = VerifyingKey::from_bytes(&pk) {
            assert!(vk.verify_strict(&m, &ed25519_dalek::Signature::from_bytes(&s)).is_err(), "{id} verify_strict");
        }
    }
    // Positive control: the unmodified op signature verifies on the same message.
    let k = keys();
    let m = hx(&v, "negative_bytes.NEG-10.msg");
    assert!(sig::verify(&pubk(&k.bob), &m, &hx(&v, "op_delta.0.author_sig").try_into().unwrap()));
}

// ------------------------------------------------------------------ relay-side negatives on a live relay

/// An in-process relay holding the vector room (room_create body), clock set to the vectors' time.
async fn vector_relay(v: &Value) -> Relay {
    let r = Relay::inproc().await;
    let st = reqwest::Client::new().post(format!("{}/v1/rooms", r.http)).body(hx(v, "room_create.body")).send().await.unwrap().status();
    assert_eq!(st, 201);
    r
}
fn vector_room(r: &Relay, k: &K, v: &Value) -> TRoom {
    let admin = Member { sk: SigningKey::from_bytes(&k.admin), cap_id: hx(v, "capcert.admin_cap_id").try_into().unwrap(), role: 4, chain: [&[1u8][..], &hx(v, "capcert.admin_cert_self_issued")].concat() };
    TRoom { id: k.room, admin, ws: r.ws.clone(), http: r.http.clone() }
}
fn bob(k: &K, v: &Value) -> Member {
    Member { sk: SigningKey::from_bytes(&k.bob), cap_id: k.bob_cap, role: 3, chain: [&[1u8][..], &hx(v, "capcert.bob_cert")].concat() }
}
fn link(k: &K, v: &Value) -> Member {
    Member { sk: SigningKey::from_bytes(&kdf(&k.link_seed, &[], b"obre1-link-sign-v1")), cap_id: k.link_cap, role: 1, chain: [&[1u8][..], &hx(v, "capcert.link_cert")].concat() }
}

#[tokio::test]
async fn relay_negatives_and_vector_ops_live() {
    let v = vectors();
    let k = keys();
    // NEG-01a: t_commit flipped, signature covers it: ERROR 2 and close.
    let r = vector_relay(&v).await;
    let room = vector_room(&r, &k, &v);
    let mut b = room.connect(&bob(&k, &v)).await.unwrap();
    b.send_raw(hx(&v, "negative_bytes.NEG-01a_frame")).await;
    let seen = b.closed_within(Duration::from_secs(2)).await.expect("NEG-01a closes");
    assert_eq!(seen.last().and_then(|f| f.err_code()), Some(2));
    // NEG-04: flags 0x01: ERROR 5.
    let mut b = room.connect(&bob(&k, &v)).await.unwrap();
    let mut f = hx(&v, "op_delta.0.frame");
    f[2] = 1;
    b.send_raw(f).await;
    assert_eq!(b.closed_within(Duration::from_secs(2)).await.expect("NEG-04 closes").last().and_then(|f| f.err_code()), Some(5));
    // NEG-02: READ link sends op_delta[0].frame: ERROR 1, nothing persisted.
    let mut l = room.connect(&link(&k, &v)).await.unwrap();
    assert_eq!(l.role, 1);
    l.send_raw(hx(&v, "op_delta.0.frame")).await;
    l.expect_error(1).await;
    assert_eq!(room.connect(&room.admin).await.unwrap().head_seq, 0);
    // The vector ops sequence with the vector chain hashes; OP_ACK 1 matches frames.OP_ACK_1 byte for byte.
    let mut b = room.connect(&bob(&k, &v)).await.unwrap();
    b.send_raw(hx(&v, "op_delta.0.frame")).await;
    let ack = b.expect(ft::OP_ACK).await;
    assert_eq!(wire::encode(ack.t, ack.epoch, ack.req, &ack.body), hx(&v, "frames.OP_ACK_1"));
    b.send_raw(wire::encode(ft::OP_DELTA, 0, 101, &hx(&v, "op_delta.1.body"))).await;
    let ack2 = b.expect(ft::OP_ACK).await;
    assert_eq!(ack2.body[24..], hx(&v, "chain.c2")[..]);
    // plain-9: CAP_QUERY with request_id 42 gets the CAP_CERTS reply frame byte for byte, request_id echoed.
    b.send_raw(hx(&v, "frames_request_id.CAP_QUERY_bob_req42")).await;
    let cc = b.expect(ft::CAP_CERTS).await;
    assert_eq!(wire::encode(cc.t, cc.epoch, cc.req, &cc.body), hx(&v, "frames_request_id.CAP_CERTS_reply_req42"));
    // NEG-08b: a link socket sends bob's EPHEMERAL (cap_id bob): dropped, never fanned out.
    let mut l = room.connect(&link(&k, &v)).await.unwrap();
    l.send_raw(hx(&v, "ephemeral.frame")).await;
    assert!(b.quiet_for(Duration::from_millis(300)).await, "NEG-08b fanned out");
    // NEG-08: the link's own EPHEMERAL (any chain16, the relay cannot see it) is fanned out.
    let own = [&k.link_cap[..], &rand::<24>(), &[0u8; 144]].concat();
    l.send(ft::EPHEMERAL, 0, 0, &own).await;
    assert_eq!(b.expect(ft::EPHEMERAL).await.body, own);
    // Bob's vector EPHEMERAL reaches the link unchanged.
    b.send_raw(hx(&v, "ephemeral.frame")).await;
    assert_eq!(l.expect(ft::EPHEMERAL).await.body, hx(&v, "ephemeral.body"));
    // NEG-06: the vector rotate with its last byte replaced: ERROR 2. The real one: c3 and the vector fanout.
    let mut a = room.connect_from(&room.admin, 0, 2, a32(&hx(&v, "chain.c2"))).await.unwrap();
    let mut bad = hx(&v, "epoch_rotate.frame");
    *bad.last_mut().unwrap() ^= 0xff;
    a.send_raw(bad).await;
    a.expect_error(2).await;
    let mut a = room.connect_from(&room.admin, 0, 2, a32(&hx(&v, "chain.c2"))).await.unwrap();
    let mut watcher = room.connect_from(&room.admin, 0, 2, a32(&hx(&v, "chain.c2"))).await.unwrap();
    a.send_raw(hx(&v, "epoch_rotate.frame")).await;
    assert_eq!(a.expect(ft::OP_ACK).await.body, [&[0u8; 16][..], &3u64.to_be_bytes(), &hx(&v, "chain.c3_epoch_rotate")].concat());
    let fo = watcher.expect(ft::OP_FANOUT).await;
    let want = hx(&v, "chain.op_fanout_rotate_frame");
    let got = wire::encode(fo.t, fo.epoch, fo.req, &fo.body);
    // server_ts_ms (bytes 16+72..16+80) is the relay's clock; every other byte matches.
    assert_eq!((got[..88].to_vec(), got[96..].to_vec()), (want[..88].to_vec(), want[96..].to_vec()));
    // NEG-01b: nonce flipped is outside the signature: a fresh relay accepts and sequences it.
    let r2 = vector_relay(&v).await;
    let room2 = vector_room(&r2, &k, &v);
    let mut b = room2.connect(&bob(&k, &v)).await.unwrap();
    b.send_raw(hx(&v, "negative_bytes.NEG-01b_frame")).await;
    assert_eq!(wire::be64(&b.expect(ft::OP_ACK).await.body[16..]), 1);
    // NEG-01c relay half: a polyglot (ciphertext and t_commit the reader cannot check) re-signed by
    // bob is sequenced: the relay holds no key, so only the client's ERR_COMMIT_MISMATCH stops it.
    let poly = op_body(&room2.id, ft::OP_DELTA, 0, &bob(&k, &v), &rand(), &[], 64);
    assert_eq!(b.put_op(&poly, 7).await.0, 2);
    // NEG-05 and NEG-07 at the socket: ERROR 2.
    let mut raised = bob(&k, &v);
    raised.chain[1 + 113] = 4;
    assert_eq!(room2.connect(&raised).await.err(), Some(Some(2)));
    let mal = Member { sk: SigningKey::from_bytes(&fixed("mallory.ed25519")), cap_id: fixed("cap_id.mallory")[..16].try_into().unwrap(), role: 3, chain: hx(&v, "negative_bytes.NEG-07_chain") };
    assert_eq!(room2.connect(&mal).await.err(), Some(Some(2)));
    let dave = Member { sk: SigningKey::from_bytes(&fixed("dave.ed25519")), cap_id: fixed("cap_id.dave")[..16].try_into().unwrap(), role: 3, chain: hx(&v, "capcert.delegated_chain_dave") };
    assert_eq!(room2.connect(&dave).await.unwrap().role, 3);
}

#[tokio::test]
async fn http_vectors_verify_on_a_live_relay() {
    let v = vectors();
    let k = keys();
    let r = vector_relay(&v).await;
    // Move the relay clock to the vectors' ts.
    let ts = n(&v, "http.put_checkpoint.ts");
    r.advance_ms((ts * 1000) as i64 - r.sh.as_ref().unwrap().clock.now_ms() as i64);
    let chain_b = [&[1u8][..], &hx(&v, "capcert.bob_cert")].concat();
    assert_eq!(at(&v, "http.chain_header").as_str().unwrap(), b64u(&chain_b));
    let http = reqwest::Client::new();
    let bobm = bob(&k, &v);
    for (name, body) in [("put_checkpoint", hx(&v, "checkpoint.blob")), ("get_checkpoint", vec![]), ("post_presign_put", at(&v, "http.post_presign_put.body_utf8").as_str().unwrap().as_bytes().to_vec())] {
        let p = format!("http.{name}");
        let (method, path) = (at(&v, &format!("{p}.method")).as_str().unwrap(), at(&v, &format!("{p}.path")).as_str().unwrap());
        assert_eq!(n(&v, &format!("{p}.body_len")) as usize, body.len());
        assert_eq!(at(&v, &format!("{p}.content_sha256_b64u")).as_str().unwrap(), b64u(&sha(&[&body])));
        let ours = http_auth(&bobm, method, path, ts, &body);
        assert_eq!(ours[0].1, at(&v, &format!("{p}.authorization")).as_str().unwrap(), "{name} authorization");
        assert_eq!(hex::encode(sig_of(&ours[0].1)), at(&v, &format!("{p}.sig")).as_str().unwrap());
        // Wrong content header for the body: refused before anything is stored.
        if !body.is_empty() {
            let mut rq = http.request(reqwest::Method::from_bytes(method.as_bytes()).unwrap(), format!("{}{path}", r.http));
            rq = rq.header("authorization", at(&v, &format!("{p}.authorization")).as_str().unwrap()).header("x-obre1-chain", b64u(&chain_b)).header("x-obre1-content-sha256", b64u(&sha(&[b"other"])));
            assert!(matches!(rq.body(body.clone()).send().await.unwrap().status().as_u16(), 400 | 401), "{name} bad content hash");
        }
        let rq = http
            .request(reqwest::Method::from_bytes(method.as_bytes()).unwrap(), format!("{}{path}", r.http))
            .header("authorization", at(&v, &format!("{p}.authorization")).as_str().unwrap())
            .header("x-obre1-chain", at(&v, "http.chain_header").as_str().unwrap())
            .header("x-obre1-content-sha256", at(&v, &format!("{p}.content_sha256_b64u")).as_str().unwrap());
        let resp = rq.body(body.clone()).send().await.unwrap();
        let want = match name { "put_checkpoint" => 201, _ => 200 };
        assert_eq!(resp.status().as_u16(), want, "{name}");
        if name == "get_checkpoint" {
            assert_eq!(resp.bytes().await.unwrap().to_vec(), hx(&v, "checkpoint.blob"));
        }
    }
}

fn sig_of(authz: &str) -> Vec<u8> {
    let s = authz.rsplit('.').next().unwrap();
    wire::b64d(s).unwrap()
}

// ------------------------------------------------------------------ agent errata E-A1, E-A3 (P0 vectors)

fn agent(v: &Value, name: &str) -> Member {
    let p = format!("capcert.{name}");
    let seed: [u8; 32] = hx(v, &format!("{p}.sign_seed")).try_into().unwrap();
    Member { sk: SigningKey::from_bytes(&seed), cap_id: hx(v, &format!("{p}.cap_id")).try_into().unwrap(), role: n(v, &format!("{p}.role")) as u8, chain: hx(v, &format!("{p}.chain")) }
}
fn chain_of(b: &[u8]) -> Vec<CapCert> {
    let mut r = wire::Rd::new(b);
    let c = wire::parse_chain(&mut r).unwrap();
    assert_eq!(r.rest(), 0);
    c
}
/// Every NEG-13..NEG-22 chain and its revoked set (NEG-23 needs relay state, see the live test).
fn agent_neg_chains(v: &Value) -> Vec<(&'static str, Vec<u8>, Vec<[u8; 16]>)> {
    let mut out = vec![];
    for name in ["NEG-13_chain", "NEG-14_chain", "NEG-15_chain", "NEG-16_chain", "NEG-17_chain", "NEG-18_chain_role2", "NEG-18_chain_role1", "NEG-19_chain", "NEG-20_chain", "NEG-20_chain_link", "NEG-22_chain"] {
        out.push((name, hx(v, &format!("negative_agent_bytes.{name}")), vec![]));
    }
    let revoked = at(v, "negative_agent_bytes.NEG-21.revoked_cap_ids").as_array().unwrap().iter().map(|x| hex::decode(x.as_str().unwrap()).unwrap().try_into().unwrap()).collect();
    out.push(("NEG-21", hx(v, "negative_agent_bytes.NEG-21.chain"), revoked));
    out
}
/// Move an in-process relay's clock to `t` seconds (the agent vectors expire 2025-12-01).
fn set_clock(r: &Relay, t: u64) {
    r.advance_ms((t * 1000) as i64 - r.sh.as_ref().unwrap().clock.now_ms() as i64);
}

#[test]
fn agent_chains_e_a1() {
    let v = vectors();
    let k = keys();
    let admin = pubk(&k.admin);
    for name in ["agent_link_write", "agent_link_read", "agent_sponsored_by_member"] {
        let m = agent(&v, name);
        let leaf = sig::validate_chain(&chain_of(&m.chain), &k.room, &admin, |_| false).unwrap_or_else(|c| panic!("{name}: ERROR {c}"));
        assert_eq!((leaf.cap_id, leaf.role), (m.cap_id, m.role), "{name}");
        assert_eq!(chain_of(&m.chain)[0].flags, 3, "{name} flags");
    }
    // The sponsored cap_id is derived from bob's cap_id and the agent key.
    let s = agent(&v, "agent_sponsored_by_member");
    assert_eq!(sha(&[b"obre1-sponsored-cap-v1", &k.bob_cap, &s.pubk()])[..16], s.cap_id);
    for (name, b, revoked) in agent_neg_chains(&v) {
        let r = sig::validate_chain(&chain_of(&b), &k.room, &admin, |c| revoked.contains(c));
        assert_eq!(r.err(), Some(2), "{name} must fail ERROR 2 at AUTH");
    }
}

#[tokio::test]
async fn agent_negatives_live() {
    let v = vectors();
    let k = keys();
    let r = vector_relay(&v).await;
    set_clock(&r, n(&v, "http.put_checkpoint.ts"));
    let room = vector_room(&r, &k, &v);
    // Positives AUTH with their own keys and roles.
    for name in ["agent_link_write", "agent_link_read", "agent_sponsored_by_member"] {
        let m = agent(&v, name);
        let c = room.connect(&m).await.unwrap_or_else(|e| panic!("{name}: {e:?}"));
        assert_eq!(c.role, m.role, "{name}");
    }
    // NEG-13..NEG-20, NEG-22: ERROR 2 and close (the key does not matter, the chain fails first).
    for (name, b, revoked) in agent_neg_chains(&v) {
        if !revoked.is_empty() {
            continue;
        }
        let m = Member { sk: SigningKey::from_bytes(&rand()), cap_id: chain_of(&b)[0].cap_id, role: 3, chain: b };
        assert_eq!(room.connect(&m).await.err(), Some(Some(2)), "{name}");
    }
    // NEG-23: caps holds the accepted chain; a second, different chain for the same cap_id is ERROR 2.
    let acc = agent(&v, "agent_sponsored_by_member");
    assert_eq!(hx(&v, "negative_agent_bytes.NEG-23.accepted_chain"), acc.chain);
    let second = Member { chain: hx(&v, "negative_agent_bytes.NEG-23.second_chain"), ..agent(&v, "agent_sponsored_by_member") };
    assert_eq!(room.connect(&second).await.err(), Some(Some(2)), "NEG-23");
    assert!(room.connect(&acc).await.is_ok(), "NEG-23 accepted chain still joins");
    // NEG-21: revoke bob; his sponsored agent's live socket gets ERROR 7, a new AUTH ERROR 2.
    let mut live = room.connect(&acc).await.unwrap();
    let mut a = room.connect(&room.admin).await.unwrap();
    let rec = epoch_record(&k.room, 1, &[0u8; 32], &[k.bob_cap], &[], &SigningKey::from_bytes(&k.admin));
    a.send(ft::EPOCH_ROTATE, 1, 9, &rec).await;
    a.expect(ft::OP_ACK).await;
    let seen = live.closed_within(Duration::from_millis(500)).await.expect("agent of revoked sponsor closed");
    assert!(seen.iter().any(|f| f.err_code() == Some(7)), "ERROR 7: {seen:?}");
    assert_eq!(room.connect(&acc).await.err(), Some(Some(2)), "NEG-21");
}

#[tokio::test]
async fn agent_checkpoint_frames_denied_and_not_counted() {
    let v = vectors();
    let k = keys();
    let r = vector_relay(&v).await;
    set_clock(&r, n(&v, "http.put_checkpoint.ts"));
    let room = vector_room(&r, &k, &v);
    let ag = agent(&v, "agent_link_write");
    assert_eq!(at(&v, "checkpoint.agent_frames_denied.cap").as_str().unwrap(), "capcert.agent_link_write");
    // checkpoint.agent_frames_denied: ERROR 1 to each, nothing persisted.
    let mut c = room.connect(&ag).await.unwrap();
    for f in ["commit_frame", "attest_frame", "dispute_frame"] {
        c.send_raw(hx(&v, &format!("checkpoint.agent_frames_denied.{f}"))).await;
        c.expect_error(1).await;
    }
    // An agent never gets a checkpoint upload.
    let blob = hx(&v, "checkpoint.blob");
    let id = hx(&v, "checkpoint.checkpoint_id");
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&k.room), b64u(&id));
    assert_eq!(http_send(&r.http, &ag, "PUT", &path, r.now_s(), blob.clone()).await.status().as_u16(), 403, "agent checkpoint PUT");
    // checkpoint.agent_attest_not_counted: bob commits the vector checkpoint (PROVISIONAL).
    let mut b = room.connect(&bob(&k, &v)).await.unwrap();
    b.send_raw(hx(&v, "op_delta.0.frame")).await;
    b.expect(ft::OP_ACK).await;
    b.send_raw(wire::encode(ft::OP_DELTA, 0, 101, &hx(&v, "op_delta.1.body"))).await;
    b.expect(ft::OP_ACK).await;
    assert_eq!(http_send(&r.http, &bob(&k, &v), "PUT", &path, r.now_s(), blob).await.status().as_u16(), 201);
    let mut watcher = room.connect(&room.admin).await.unwrap();
    b.send(ft::CHECKPOINT_COMMIT, 0, 5, &[hx(&v, "checkpoint.header"), hx(&v, "checkpoint.author_sig")].concat()).await;
    assert_eq!(b.expect(ft::CHECKPOINT_STATUS).await.body, [&id[..], &[1]].concat());
    watcher.drain().await;
    let ab = hx(&v, "checkpoint.agent_attest_not_counted.agent_attest_body");
    assert_eq!(ab[48..64], ag.cap_id);
    c.send(ft::CHECKPOINT_ATTEST, 0, 6, &ab).await;
    c.expect_error(1).await;
    assert!(watcher.quiet_for(Duration::from_millis(300)).await, "agent attest moved the checkpoint");
    // One attest from a distinct person (admin) moves it to VERIFIED.
    watcher.send(ft::CHECKPOINT_ATTEST, 0, 7, &hx(&v, "checkpoint.attest_body")).await;
    assert_eq!(watcher.expect(ft::CHECKPOINT_STATUS).await.body, [&id[..], &[2]].concat());
}

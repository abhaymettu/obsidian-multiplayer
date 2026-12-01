//! KILL-06 relay half (04 section 3; SPEC 5.3, 5.10, ADR-08, ADR-09).
mod common;
use common::*;
use obre1_relay::wire::{self, ft};
use std::time::{Duration, Instant};

const Z32: [u8; 32] = [0; 32];

async fn head(room: &TRoom) -> u64 {
    room.connect(&room.admin).await.unwrap().head_seq
}

#[tokio::test]
async fn rotate_closes_revoked_within_100ms_and_backdated_op_is_stale() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let carol = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    let mut c = room.connect(&carol).await.unwrap();
    let mut a = room.connect(&room.admin).await.unwrap();
    // Carol's op at epoch 0 is fine before the rotate.
    c.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &carol, &rand(), &[], 32), 1).await;
    a.expect(ft::CAP_CERTS).await;
    a.expect(ft::OP_FANOUT).await;
    b.expect(ft::CAP_CERTS).await;
    b.expect(ft::OP_FANOUT).await;
    // Non-admin rotate: ERROR 1 and close.
    let mut b2 = room.connect(&bob).await.unwrap();
    let rec_bob = epoch_record(&room.id, 1, &Z32, &[carol.cap_id], &[bob.cap_id], &bob.sk);
    b2.send(ft::EPOCH_ROTATE, 1, 0, &rec_bob).await;
    b2.expect_error(1).await;
    // Wrong new_epoch: ERROR 8.
    a.send(ft::EPOCH_ROTATE, 2, 0, &epoch_record(&room.id, 2, &Z32, &[carol.cap_id], &[], &room.admin.sk)).await;
    a.expect_error(8).await;
    // Bad signature: ERROR 2 (NEG-06 shape).
    let mut bad = epoch_record(&room.id, 1, &Z32, &[carol.cap_id], &[bob.cap_id], &room.admin.sk);
    *bad.last_mut().unwrap() ^= 1;
    let mut a2 = room.connect(&room.admin).await.unwrap();
    a2.send(ft::EPOCH_ROTATE, 1, 0, &bad).await;
    a2.expect_error(2).await;
    // The real rotate revokes carol.
    let rec = epoch_record(&room.id, 1, &Z32, &[carol.cap_id], &[bob.cap_id, room.admin.cap_id], &room.admin.sk);
    let t0 = Instant::now();
    a.send(ft::EPOCH_ROTATE, 1, 0, &rec).await;
    let seen = c.closed_within(Duration::from_millis(100)).await.expect("revoked socket closed within 100 ms");
    let dt = t0.elapsed();
    assert!(seen.iter().any(|f| f.err_code() == Some(7)), "ERROR 7 before close: {seen:?}");
    assert!(dt < Duration::from_millis(100), "{dt:?}");
    // The rest get the rotate as an OP_FANOUT with header epoch 1; the sender gets OP_ACK with a zero
    // op_id, the seq and the chain hash (driver's pick 2026-11-29 19:34, as BUILD-1's client expects).
    let f = b.expect(ft::OP_FANOUT).await;
    assert_eq!(f.epoch, 1);
    let e = fanout_entry(&f.body);
    assert_eq!((e.seq, e.entry_type, e.epoch), (2, ft::EPOCH_ROTATE, 1));
    assert_eq!(e.entry, rec);
    let ack = a.expect(ft::OP_ACK).await;
    assert_eq!(ack.epoch, 1);
    assert_eq!(ack.body, [&[0u8; 16][..], &2u64.to_be_bytes(), &e.chain_hash].concat());
    assert!(a.quiet_for(Duration::from_millis(150)).await, "no OP_FANOUT of its own rotate to the sender");
    // A back-dated epoch-0 op after the rotate: ERROR 8, socket stays open, nothing persisted.
    let before = head(&room).await;
    b.send(ft::OP_DELTA, 0, 5, &op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 32)).await;
    b.expect_error(8).await;
    assert_eq!(head(&room).await, before);
    // At epoch 1 the same member is sequenced.
    b.epoch = 1;
    let (s, _) = b.put_op(&op_body(&room.id, ft::OP_DELTA, 1, &bob, &rand(), &[], 32), 6).await;
    assert_eq!(s, before + 1);
    // Carol cannot come back: ERROR 7.
    assert_eq!(room.connect(&carol).await.err(), Some(Some(7)));
    // A second rotate must chain on the first record's hash.
    a.send(ft::EPOCH_ROTATE, 2, 0, &epoch_record(&room.id, 2, &Z32, &[], &[bob.cap_id], &room.admin.sk)).await;
    a.expect_error(6).await;
    let mut a3 = room.connect(&room.admin).await.unwrap();
    a3.send(ft::EPOCH_ROTATE, 2, 0, &epoch_record(&room.id, 2, &wire::sha256(&[&rec]), &[], &[bob.cap_id], &room.admin.sk)).await;
    assert_eq!(a3.expect(ft::OP_ACK).await.epoch, 2);
    // CAP_QUERY n=0 omits the revoked cap.
    a3.send(ft::CAP_QUERY, 2, 0, &0u16.to_be_bytes()).await;
    let ids = cap_cert_ids(&a3.expect(ft::CAP_CERTS).await.body);
    assert!(!ids.contains(&carol.cap_id) && ids.contains(&bob.cap_id));
}

#[tokio::test]
async fn read_link_op_delta_denied_zero_bytes() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let link = room.link();
    let mut l = room.connect(&link).await.unwrap();
    assert_eq!(l.role, 1);
    l.send(ft::OP_DELTA, 0, 1, &op_body(&room.id, ft::OP_DELTA, 0, &link, &rand(), &[], 32)).await;
    l.expect_error(1).await;
    // ERROR 1 keeps the socket open (5.16): a PING still gets its PONG.
    l.send(ft::PING, 0, 0, &7u64.to_be_bytes()).await;
    assert_eq!(l.expect(ft::PONG).await.body, 7u64.to_be_bytes());
    assert_eq!(head(&room).await, 0);
    let db = rusqlite::Connection::open(r.data_dir().join("relay.db")).unwrap();
    let n: i64 = db.query_row("SELECT COUNT(*) FROM log", [], |x| x.get(0)).unwrap();
    assert_eq!(n, 0, "0 rows persisted");
    // COMMENT role: OP_COMMENT accepted, OP_DELTA denied.
    let cm = room.member(2);
    let mut c = room.connect(&cm).await.unwrap();
    c.send(ft::OP_COMMENT, 0, 1, &op_body(&room.id, ft::OP_COMMENT, 0, &cm, &rand(), &[], 32)).await;
    c.expect(ft::OP_ACK).await;
    c.send(ft::OP_DELTA, 0, 2, &op_body(&room.id, ft::OP_DELTA, 0, &cm, &rand(), &[], 32)).await;
    c.expect_error(1).await;
    // An op signed for another cap_id than the socket's: ERROR 1.
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    b.send(ft::OP_DELTA, 0, 3, &op_body(&room.id, ft::OP_DELTA, 0, &cm, &rand(), &[], 32)).await;
    b.expect_error(1).await;
}

#[tokio::test]
async fn foreign_and_self_issued_chains_refused() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let carol = room.member(4);
    // Positive control: a leaf carol issued is accepted.
    let dave = room.delegated(&carol, 3);
    assert_eq!(room.connect(&dave).await.unwrap().role, 3);
    // NEG-07: mallory self-signs a WRITE leaf and puts carol's valid ADMIN cert behind it.
    let msk = key_from(&rand());
    let mcap: [u8; 16] = rand();
    let leaf = make_cert(&room.id, &mcap, &msk.verifying_key().to_bytes(), &rand(), 3, 0, 0, 0, &msk);
    let mallory = Member { sk: msk, cap_id: mcap, role: 3, chain: [&[2u8][..], &leaf, carol.leaf()].concat() };
    assert_eq!(room.connect(&mallory).await.err(), Some(Some(2)));
    // Mallory's self-issued single cert.
    let solo = Member { sk: key_from(&mallory.sk.to_bytes()), cap_id: mcap, role: 3, chain: [&[1u8][..], &leaf].concat() };
    assert_eq!(room.connect(&solo).await.err(), Some(Some(2)));
    // A self-issued ADMIN cert with another admin key.
    let fake_admin = Member { sk: key_from(&rand()), cap_id: rand(), role: 4, chain: vec![] };
    let fc = make_cert(&room.id, &fake_admin.cap_id, &fake_admin.pubk(), &rand(), 4, 0, 0, 0, &fake_admin.sk);
    let fake_admin = Member { chain: [&[1u8][..], &fc].concat(), ..fake_admin };
    assert_eq!(room.connect(&fake_admin).await.err(), Some(Some(2)));
    // NEG-05 shape: role byte raised after signing.
    let bob = room.member(3);
    let mut chain = bob.chain.clone();
    chain[1 + 113] = 4;
    let raised = Member { chain, ..bob };
    assert_eq!(room.connect(&raised).await.err(), Some(Some(2)));
    // Leaf of a delegated chain may not be ADMIN, and a link may not issue.
    let up = room.delegated(&carol, 4);
    assert_eq!(room.connect(&up).await.err(), Some(Some(2)));
    // A cert for another room.
    let other = TRoom { id: rand(), admin: room.member(4), ws: room.ws.clone(), http: room.http.clone() };
    let stray = Member { ..room.member(3) };
    let sc = make_cert(&other.id, &stray.cap_id, &stray.pubk(), &rand(), 3, 0, 0, 0, &room.admin.sk);
    let stray = Member { chain: [&[1u8][..], &sc].concat(), ..stray };
    assert_eq!(room.connect(&stray).await.err(), Some(Some(2)));
}

#[tokio::test]
async fn expired_cert_refused_and_closed_at_expiry() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let now = r.now_s();
    let gone = room.member_opts(3, 0, now - 1, 0);
    assert_eq!(room.connect(&gone).await.err(), Some(Some(2)));
    let soon = room.member_opts(3, 0, now + 1, 0);
    let mut c = room.connect(&soon).await.unwrap();
    let seen = c.closed_within(Duration::from_secs(3)).await.expect("closed at expiry");
    assert_eq!(seen.last().and_then(|f| f.err_code()), Some(2));
    // min_epoch above the room epoch is refused.
    assert_eq!(room.connect(&room.member_opts(3, 1, 0, 0)).await.err(), Some(Some(2)));
}

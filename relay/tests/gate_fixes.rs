//! Red-first tests for the serious lines of the design-gate check of c85b418 (neon, 2026-11-29 19:10):
//! U1 short CAP_QUERY, C18 every chain cert's expiry and min_epoch, C24 the checkpoint author's chain
//! in plan 2, C26 SYNC_REQ hash, restart after a full prune, TRIM, C34 stalled socket, U2 oversize frame.
mod common;
use common::*;
use obre1_relay::wire::{self, ft};
use std::time::Duration;

const H: i64 = 3_600_000;

async fn upload(r: &Relay, room: &TRoom, m: &Member, id: &[u8; 16], blob: &[u8]) {
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(id));
    assert_eq!(http_send(&r.http, m, "PUT", &path, r.now_s(), blob.to_vec()).await.status(), 201);
}

fn sync_req(seq: u64, h: &[u8; 32]) -> Vec<u8> {
    [&seq.to_be_bytes()[..], h].concat()
}

/// Frames up to and including SYNC_DONE.
async fn until_done(c: &mut Client) -> Vec<Frame> {
    let mut v = vec![];
    loop {
        let f = c.recv().await.expect("frame before SYNC_DONE");
        let t = f.t;
        v.push(f);
        if t == ft::SYNC_DONE || t == ft::ERROR {
            return v;
        }
    }
}

#[tokio::test]
async fn u1_short_cap_query_is_error5_and_room_survives() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    for body in [&[][..], &[0u8][..]] {
        let mut a = room.connect(&room.admin).await.unwrap();
        a.send(ft::CAP_QUERY, 0, 1, body).await;
        let seen = a.closed_within(Duration::from_secs(3)).await.expect("closed");
        assert_eq!(seen.last().and_then(|f| f.err_code()), Some(5), "{} B body", body.len());
    }
    // The room actor is still alive: a member joins and appends.
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.expect("room still serves");
    let body = op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 64);
    assert_eq!(b.put_op(&body, 7).await.0, 1);
}

#[tokio::test]
async fn c18_intermediate_cert_expiry_and_min_epoch() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let now = r.now_s();
    // An expired ADMIN intermediate.
    let mid = room.member_opts(4, 0, now - 1, 0);
    assert_eq!(room.connect(&room.delegated(&mid, 3)).await.err(), Some(Some(2)));
    // An ADMIN intermediate whose min_epoch is above the room epoch.
    let mid = room.member_opts(4, 1, 0, 0);
    assert_eq!(room.connect(&room.delegated(&mid, 3)).await.err(), Some(Some(2)));
    // An intermediate expiring in 1 s: the socket closes at its expiry with ERROR 2.
    let mid = room.member_opts(4, 0, now + 1, 0);
    let mut c = room.connect(&room.delegated(&mid, 3)).await.expect("valid until expiry");
    let seen = c.closed_within(Duration::from_secs(3)).await.expect("closed at intermediate expiry");
    assert_eq!(seen.last().and_then(|f| f.err_code()), Some(2));
    // HTTP: min_epoch above the room epoch (leaf or intermediate) and an expired intermediate are refused.
    let path = format!("/v1/rooms/{}/blobs/presign-put", b64u(&room.id));
    let req = |id: [u8; 16]| serde_json::to_vec(&serde_json::json!({"blob_id": b64u(&id), "size": 10})).unwrap();
    let ok = room.member(3);
    assert_eq!(http_send(&r.http, &ok, "POST", &path, r.now_s(), req(rand())).await.status(), 200, "control");
    for m in [room.member_opts(3, 1, 0, 0), room.delegated(&room.member_opts(4, 1, 0, 0), 3), room.delegated(&room.member_opts(4, 0, now - 1, 0), 3)] {
        let st = http_send(&r.http, &m, "POST", &path, r.now_s(), req(rand())).await.status();
        assert_eq!(st, 403);
    }
}

/// Carol (WRITE) authors a checkpoint covering the head, Bob attests it (VERIFIED). Returns the id.
async fn verified_ckpt_at_head(r: &Relay, room: &TRoom, bob: &Member, carol: &Member) -> [u8; 16] {
    let mut b = room.connect(bob).await.unwrap();
    let mut c = room.connect(carol).await.unwrap();
    let mut hs = vec![[0u8; 32]];
    for i in 0..3u32 {
        hs.push(b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, bob, &rand(), &[], 40), i).await.1);
    }
    let (id, blob, dig) = (rand::<16>(), rand::<32>().repeat(8), rand::<32>());
    upload(r, room, carol, &id, &blob).await;
    c.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, &[0; 16], 3, &hs[3], &dig, &blob, carol)).await;
    assert_eq!(c.expect(ft::CHECKPOINT_STATUS).await.body, [&id[..], &[1]].concat());
    b.send(ft::CHECKPOINT_ATTEST, 0, 0, &attest_body(b"obre1-attest-v1", &room.id, &id, &dig, bob)).await;
    assert_eq!(c.expect(ft::CHECKPOINT_STATUS).await.body, [&id[..], &[2]].concat());
    id
}

#[tokio::test]
async fn c24_c26_checkpoint_author_chain_and_restart_after_full_prune() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let (bob, carol, dave) = (room.member(3), room.member(3), room.member(1));
    let id = verified_ckpt_at_head(&r, &room, &bob, &carol).await;
    // C24: Dave never saw Carol and the tail is empty; the join sync still carries Carol's chain,
    // before SYNC_CHECKPOINT.
    let d = room.connect(&dave).await.unwrap();
    assert_eq!(d.plan, 2);
    let types: Vec<u8> = d.sync.iter().map(|f| f.t).collect();
    assert_eq!(types, vec![ft::AUTH_OK, ft::CAP_CERTS, ft::SYNC_CHECKPOINT, ft::SYNC_DONE]);
    assert_eq!(cap_cert_ids(&d.sync[1].body), vec![carol.cap_id]);
    assert_eq!(&d.sync[2].body[1 + 37..1 + 53], &id);
    // Prune everything (covers_seq == head), then SYNC_REQ from 0: CAP_CERTS (author), SYNC_CHECKPOINT.
    r.advance_ms(24 * H + 1000);
    r.tick(&room.id).await;
    let mut d = room.connect_from(&dave, 0, 3, d.head_hash).await.unwrap();
    d.send(ft::SYNC_REQ, 0, 5, &sync_req(0, &[0; 32])).await;
    let got: Vec<u8> = until_done(&mut d).await.iter().map(|f| f.t).collect();
    assert_eq!(got, vec![ft::CAP_CERTS, ft::SYNC_CHECKPOINT, ft::SYNC_DONE]);
    // C26: after a restart on the same data the pruned anchor is still known.
    let r2 = r.reopen().await;
    let room2 = TRoom { id: room.id, admin: room.member(4), ws: r2.ws.clone(), http: r2.http.clone() };
    let mut d2 = room2.connect_from(&dave, 0, 3, d.head_hash).await.unwrap();
    d2.send(ft::SYNC_REQ, 0, 6, &sync_req(0, &[0; 32])).await;
    let got: Vec<u8> = until_done(&mut d2).await.iter().map(|f| f.t).collect();
    assert_eq!(got, vec![ft::CAP_CERTS, ft::SYNC_CHECKPOINT, ft::SYNC_DONE], "after restart");
}

#[tokio::test]
async fn c26_sync_req_checks_since_chain_hash() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    let mut hs = vec![[0u8; 32]];
    for i in 0..3u32 {
        hs.push(b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), i).await.1);
    }
    let mut a = room.connect_from(&room.admin, 0, 3, hs[3]).await.unwrap();
    // Right hash: seq 2 and 3.
    a.send(ft::SYNC_REQ, 0, 1, &sync_req(1, &hs[1])).await;
    let fs = until_done(&mut a).await;
    let seqs: Vec<u64> = fs.iter().filter(|f| f.t == ft::OP_BATCH).flat_map(|f| batch_entries(&f.body)).map(|e| e.seq).collect();
    assert_eq!(seqs, vec![2, 3]);
    // A hash the relay never issued at that seq: no entries (as plan 3 at AUTH), only SYNC_DONE.
    a.send(ft::SYNC_REQ, 0, 2, &sync_req(1, &[9; 32])).await;
    let got: Vec<u8> = until_done(&mut a).await.iter().map(|f| f.t).collect();
    assert_eq!(got, vec![ft::SYNC_DONE]);
}

#[tokio::test]
async fn c26_trim_epoch_gives_anchor_pruned() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    let mut hs = vec![[0u8; 32]];
    for i in 0..2u32 {
        hs.push(b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), i).await.1);
    }
    let mut a = room.connect_from(&room.admin, 0, 2, hs[2]).await.unwrap();
    // ADMIN rotates with ext TLV 0x01 TRIM(root_frontiers) at seq 3.
    let trim = [&[1u8][..], &4u16.to_be_bytes(), &[1, 2, 3, 4]].concat();
    a.send(ft::EPOCH_ROTATE, 1, 9, &epoch_record_ext(&room.id, 1, &[0; 32], &[], &[], &trim, &room.admin.sk)).await;
    let f = a.expect(ft::OP_ACK).await;
    let rot = fanout_entry(&b.expect(ft::OP_FANOUT).await.body);
    assert_eq!((rot.seq, &f.body[24..56]), (3, &rot.chain_hash[..]));
    // SYNC_REQ from before the trim: ERROR 10, socket stays open.
    a.send(ft::SYNC_REQ, 1, 1, &sync_req(1, &hs[1])).await;
    a.expect_error(10).await;
    // From the trim record itself: fine.
    a.send(ft::SYNC_REQ, 1, 2, &sync_req(3, &rot.chain_hash)).await;
    let got: Vec<u8> = until_done(&mut a).await.iter().map(|f| f.t).collect();
    assert_eq!(got, vec![ft::SYNC_DONE]);
}

#[tokio::test]
async fn c34_stalled_socket_closed_past_outbound_max() {
    let lim = obre1_relay::Limits { outbound_max: 256 * 1024, op_burst: 1000.0, op_rate: 1000.0, ..Default::default() };
    let r = Relay::inproc_with(lim).await;
    let room = r.create_room().await;
    let (bob, carol) = (room.member(3), room.member(1));
    let mut c = room.connect(&carol).await.unwrap();
    let mut b = room.connect(&bob).await.unwrap();
    // Carol never reads while Bob writes 300 ops of 100 KB (30 MB, far past kernel buffers).
    for i in 0..300u32 {
        b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 100_000), i).await;
    }
    let seen = c.closed_within(Duration::from_secs(10)).await.expect("stalled socket closed");
    let n = seen.iter().filter(|f| f.t == ft::OP_FANOUT).count();
    assert!(n < 300, "all {n} fanouts were queued for a stalled socket");
}

#[tokio::test]
async fn u2_frame_over_transport_limit_gets_error3() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    b.send_raw(wire::encode(ft::OP_DELTA, 0, 3, &vec![7u8; 3 * 1024 * 1024])).await;
    let seen = b.closed_within(Duration::from_secs(5)).await.expect("closed");
    assert_eq!(seen.last().and_then(|f| f.err_code()), Some(3), "{seen:?}");
}

// Round 2: serious lines of the design-gate recheck of 398ede4 (neon, 2026-11-29 19:37).

/// Carol commits covering the head (prev `prev`), Bob attests: VERIFIED.
async fn verify_next(r: &Relay, room: &TRoom, bob: &Member, carol: &Member, prev: &[u8; 16], seq: u64, hash: &[u8; 32]) -> [u8; 16] {
    let mut b = room.connect(bob).await.unwrap();
    let mut c = room.connect(carol).await.unwrap();
    let (id, blob, dig) = (rand::<16>(), rand::<32>().repeat(8), rand::<32>());
    upload(r, room, carol, &id, &blob).await;
    c.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, prev, seq, hash, &dig, &blob, carol)).await;
    assert_eq!(c.expect(ft::CHECKPOINT_STATUS).await.body, [&id[..], &[1]].concat());
    b.send(ft::CHECKPOINT_ATTEST, 0, 0, &attest_body(b"obre1-attest-v1", &room.id, &id, &dig, bob)).await;
    assert_eq!(c.expect(ft::CHECKPOINT_STATUS).await.body, [&id[..], &[2]].concat());
    id
}

#[tokio::test]
async fn c18r2_sync_req_at_prune_point_after_second_verified_checkpoint() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let (bob, carol, dave) = (room.member(3), room.member(3), room.member(1));
    let mut hs = vec![[0u8; 32]];
    let mut b = room.connect(&bob).await.unwrap();
    for i in 0..3u32 {
        hs.push(b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), i).await.1);
    }
    let k1 = verify_next(&r, &room, &bob, &carol, &[0; 16], 3, &hs[3]).await;
    r.advance_ms(24 * H + 1000);
    r.tick(&room.id).await; // pruned up to 3
    let mut b = room.connect_from(&bob, 0, 3, hs[3]).await.unwrap();
    for i in 0..2u32 {
        hs.push(b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), 10 + i).await.1);
    }
    verify_next(&r, &room, &bob, &carol, &k1, 5, &hs[5]).await;
    // SYNC_REQ exactly at the prune point: entries 4 and 5, the first linking to the real hash at 3.
    let mut d = room.connect_from(&dave, 0, 5, hs[5]).await.unwrap();
    d.send(ft::SYNC_REQ, 0, 1, &sync_req(3, &hs[3])).await;
    let got = until_done(&mut d).await;
    let es: Vec<_> = got.iter().filter(|f| f.t == ft::OP_BATCH).flat_map(|f| batch_entries(&f.body)).collect();
    assert_eq!(es.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![4, 5]);
    assert_eq!(es[0].prev_chain_hash, hs[3], "prev_chain_hash at the prune point");
    // A hash the relay never issued at 3: SYNC_DONE only.
    d.send(ft::SYNC_REQ, 0, 2, &sync_req(3, &[7; 32])).await;
    let got: Vec<u8> = until_done(&mut d).await.iter().map(|f| f.t).collect();
    assert_eq!(got, vec![ft::SYNC_DONE]);
    // The same after a restart.
    let r2 = r.reopen().await;
    let room2 = TRoom { id: room.id, admin: room.member(4), ws: r2.ws.clone(), http: r2.http.clone() };
    let mut d2 = room2.connect_from(&dave, 0, 5, hs[5]).await.unwrap();
    d2.send(ft::SYNC_REQ, 0, 3, &sync_req(3, &hs[3])).await;
    let got = until_done(&mut d2).await;
    let es: Vec<_> = got.iter().filter(|f| f.t == ft::OP_BATCH).flat_map(|f| batch_entries(&f.body)).collect();
    assert_eq!(es.first().map(|e| e.prev_chain_hash), Some(hs[3]), "after restart");
}

#[tokio::test]
async fn u1r2_checkpoint_gc_returns_room_storage() {
    let r = Relay::inproc_with(obre1_relay::Limits { room_storage_max: 3000, ..Default::default() }).await;
    let room = r.create_room().await;
    let carol = room.member(3);
    async fn put(r: &Relay, room: &TRoom, m: &Member) -> u16 {
        let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&rand::<16>()));
        http_send(&r.http, m, "PUT", &path, r.now_s(), vec![9u8; 2000]).await.status().as_u16()
    }
    assert_eq!(put(&r, &room, &carol).await, 201);
    assert_eq!(put(&r, &room, &carol).await, 507, "control: quota holds while the first upload is on disk");
    // The never-committed upload is collected after 1 h; its bytes go back to the room.
    r.advance_ms(H + 60_000);
    r.tick(&room.id).await;
    assert_eq!(put(&r, &room, &carol).await, 201, "storage freed by GC");
}

/// Design-gate check of 38e94a0 (neon, 2026-11-29 20:12), C25: SPEC 5.10 B27 "no wrap for a revoked
/// cap" holds across epochs (ERROR 5), and an issuer whose ADMIN cert has expired at the relay's check
/// time is not "the subject of a valid ADMIN cert" (ERROR 2).
#[tokio::test]
async fn c25_rotate_wrap_for_earlier_revoked_cap_and_expired_admin_issuer() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let carol = room.member(3);
    let now = r.now_s();
    let eve = room.member_opts(4, 0, now + 30, 0);
    for m in [&bob, &carol] {
        room.connect(m).await.unwrap();
    }
    assert_eq!(room.connect(&eve).await.unwrap().role, 4, "eve's ADMIN cert is valid and stored");
    let mut a = room.connect(&room.admin).await.unwrap();
    let rec1 = epoch_record(&room.id, 1, &[0u8; 32], &[carol.cap_id], &[bob.cap_id, room.admin.cap_id], &room.admin.sk);
    a.send(ft::EPOCH_ROTATE, 1, 0, &rec1).await;
    assert_eq!(a.expect(ft::OP_ACK).await.epoch, 1);
    let h1 = wire::sha256(&[&rec1]);
    // Epoch 2 wraps to carol, revoked at epoch 1: ERROR 5, nothing appended.
    let mut ws = vec![bob.cap_id, carol.cap_id, room.admin.cap_id];
    ws.sort();
    let mut a2 = room.connect(&room.admin).await.unwrap();
    a2.send(ft::EPOCH_ROTATE, 2, 0, &epoch_record(&room.id, 2, &h1, &[], &ws, &room.admin.sk)).await;
    a2.expect_error(5).await;
    // Eve's cert expires: a record she signs is refused with ERROR 2.
    r.advance_ms(60_000);
    let mut a3 = room.connect(&room.admin).await.unwrap();
    a3.send(ft::EPOCH_ROTATE, 2, 0, &epoch_record(&room.id, 2, &h1, &[], &[bob.cap_id], &eve.sk)).await;
    a3.expect_error(2).await;
    // Control: the root admin's epoch-2 record is sequenced right after rec1.
    let mut a4 = room.connect(&room.admin).await.unwrap();
    a4.send(ft::EPOCH_ROTATE, 2, 0, &epoch_record(&room.id, 2, &h1, &[], &[bob.cap_id], &room.admin.sk)).await;
    let ack = a4.expect(ft::OP_ACK).await;
    assert_eq!((ack.epoch, u64::from_be_bytes(ack.body[16..24].try_into().unwrap())), (2, 2));
}

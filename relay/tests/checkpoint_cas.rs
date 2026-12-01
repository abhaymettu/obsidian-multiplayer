//! KILL-02 relay half (SPEC 5.11, B4): CAS, PROVISIONAL to VERIFIED, dispute rollback, prune timing.
mod common;
use common::*;
use obre1_relay::wire::ft;

const H: i64 = 3_600_000;

async fn upload(r: &Relay, room: &TRoom, m: &Member, id: &[u8; 16], blob: &[u8]) {
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(id));
    assert_eq!(http_send(&r.http, m, "PUT", &path, r.now_s(), blob.to_vec()).await.status(), 201);
}

fn log_rows(r: &Relay) -> i64 {
    let db = rusqlite::Connection::open(r.data_dir().join("relay.db")).unwrap();
    db.query_row("SELECT COUNT(*) FROM log", [], |x| x.get(0)).unwrap()
}

#[tokio::test]
async fn provisional_verified_dispute_prune() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let (bob, carol, dan) = (room.member(3), room.member(3), room.member(3));
    let mut b = room.connect(&bob).await.unwrap();
    let mut c = room.connect(&carol).await.unwrap();
    let mut d = room.connect(&dan).await.unwrap();
    let mut ops = vec![];
    let mut hs = vec![[0u8; 32]];
    for i in 0..4u32 {
        let body = op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40);
        hs.push(b.put_op(&body, i).await.1);
        ops.push(body);
    }
    // Commit by WRITE: PROVISIONAL.
    let (id1, blob1, dig1) = (rand::<16>(), rand::<32>().repeat(8), rand::<32>());
    upload(&r, &room, &bob, &id1, &blob1).await;
    b.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id1, &[0; 16], 2, &hs[2], &dig1, &blob1, &bob)).await;
    let st = loop { let f = b.recv().await.unwrap(); if f.t == ft::CHECKPOINT_STATUS { break f } };
    assert_eq!(st.body, [&id1[..], &[1]].concat());
    // Blob mismatch for a header: CAS conflict.
    let id_bad = rand::<16>();
    upload(&r, &room, &bob, &id_bad, &blob1).await;
    let mut other = blob1.clone();
    other[0] ^= 1;
    b.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id_bad, &id1, 3, &hs[3], &dig1, &other, &bob)).await;
    b.expect_error(6).await;
    // Author's own attest does not count; a wrong digest is ignored; carol's matching attest verifies it.
    d.drain().await;
    b.send(ft::CHECKPOINT_ATTEST, 0, 0, &attest_body(b"obre1-attest-v1", &room.id, &id1, &dig1, &bob)).await;
    c.send(ft::CHECKPOINT_ATTEST, 0, 0, &attest_body(b"obre1-attest-v1", &room.id, &id1, &rand(), &carol)).await;
    assert!(d.quiet_for(std::time::Duration::from_millis(200)).await);
    c.send(ft::CHECKPOINT_ATTEST, 0, 0, &attest_body(b"obre1-attest-v1", &room.id, &id1, &dig1, &carol)).await;
    let st = loop { let f = d.recv().await.unwrap(); if f.t == ft::CHECKPOINT_STATUS { break f } };
    assert_eq!(st.body, [&id1[..], &[2]].concat());
    // A second checkpoint on top, PROVISIONAL, then two disputes roll it back to id1.
    let (id2, blob2, dig2) = (rand::<16>(), rand::<32>().repeat(4), rand::<32>());
    upload(&r, &room, &bob, &id2, &blob2).await;
    b.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id2, &id1, 4, &hs[4], &dig2, &blob2, &bob)).await;
    let st = loop { let f = d.recv().await.unwrap(); if f.t == ft::CHECKPOINT_STATUS { break f } };
    assert_eq!(st.body, [&id2[..], &[1]].concat());
    c.drain().await;
    d.drain().await;
    c.send(ft::CHECKPOINT_DISPUTE, 0, 0, &attest_body(b"obre1-dispute-v1", &room.id, &id2, &dig2, &carol)).await;
    assert!(d.quiet_for(std::time::Duration::from_millis(200)).await, "one dispute must not roll back");
    d.send(ft::CHECKPOINT_DISPUTE, 0, 0, &attest_body(b"obre1-dispute-v1", &room.id, &id2, &dig2, &dan)).await;
    let st = loop { let f = c.recv().await.unwrap(); if f.t == ft::CHECKPOINT_STATUS { break f } };
    assert_eq!(st.body, [&id2[..], &[3]].concat());
    // Active is id1 again: a commit with prev = id2 conflicts, with prev = id1 is accepted.
    let id3 = rand::<16>();
    upload(&r, &room, &bob, &id3, &blob2).await;
    b.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id3, &id2, 4, &hs[4], &dig2, &blob2, &bob)).await;
    b.expect_error(6).await;
    // Prune: nothing before 24 h after VERIFIED (id1 covers seq 2), then seq <= 2 is gone.
    assert_eq!(log_rows(&r), 4);
    r.advance_ms(23 * H);
    r.tick(&room.id).await;
    assert_eq!(log_rows(&r), 4, "pruned before 24 h");
    r.advance_ms(H + 1000);
    r.tick(&room.id).await;
    assert_eq!(log_rows(&r), 2, "not pruned after 24 h");
    // B4: a re-sent op whose parents were pruned is still sequenced.
    let mut b = room.connect_from(&bob, 0, 4, hs[4]).await.unwrap();
    let child = op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[obre1_relay::wire::sha256(&[&ops[0]])], 40);
    assert_eq!(b.put_op(&child, 50).await.0, 5);
    assert_eq!(b.put_op(&ops[0], 51).await.0, 6, "pruned op_id is sequenced again");
    // SYNC_REQ from a pruned anchor with a verified checkpoint: SYNC_CHECKPOINT then the tail.
    b.send(ft::SYNC_REQ, 0, 9, &[&1u64.to_be_bytes()[..], &hs[1]].concat()).await;
    let f = b.expect(ft::SYNC_CHECKPOINT).await;
    assert_eq!(&f.body[1 + 37..1 + 53], &id1);
    let tail: Vec<u64> = batch_entries(&b.expect(ft::OP_BATCH).await.body).iter().map(|e| e.seq).collect();
    assert_eq!(tail, vec![3, 4, 5, 6]);
    b.expect(ft::SYNC_DONE).await;
}

#[tokio::test]
async fn no_verified_checkpoint_means_no_prune() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    let mut h = [0u8; 32];
    for i in 0..3 {
        h = b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), i).await.1;
    }
    let (id, blob) = (rand::<16>(), rand::<32>().to_vec());
    upload(&r, &room, &bob, &id, &blob).await;
    b.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, &[0; 16], 3, &h, &rand(), &blob, &bob)).await;
    b.expect(ft::CHECKPOINT_STATUS).await;
    r.advance_ms(48 * H);
    r.tick(&room.id).await;
    assert_eq!(log_rows(&r), 3, "PROVISIONAL never prunes");
}

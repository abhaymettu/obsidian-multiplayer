//! P0-3 relay half against the real relay binary: rows lost from the durable tail are re-uploaded
//! by another member and land at their original seqs and chain hashes. Invalid re-uploads stay refused.
mod common;
use common::*;
use obre1_relay::wire::ft;

fn truncate_tail(data: &std::path::Path, room: &[u8; 32], n: u64) {
    let db = rusqlite::Connection::open(data.join("relay.db")).unwrap();
    let head: i64 = db.query_row("SELECT head_seq FROM rooms WHERE room_id=?1", [&room[..]], |r| r.get(0)).unwrap();
    let cut = head - n as i64 + 1;
    db.execute("DELETE FROM op_ids WHERE room_id=?1 AND seq>=?2", rusqlite::params![&room[..], cut]).unwrap();
    db.execute("DELETE FROM log WHERE room_id=?1 AND seq>=?2", rusqlite::params![&room[..], cut]).unwrap();
    let (hs, hh): (i64, Vec<u8>) = if cut > 1 {
        db.query_row("SELECT seq, chain_hash FROM log WHERE room_id=?1 AND seq=?2", rusqlite::params![&room[..], cut - 1], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    } else {
        (0, vec![0u8; 32])
    };
    db.execute("UPDATE rooms SET head_seq=?2, head_hash=?3 WHERE room_id=?1", rusqlite::params![&room[..], hs, hh]).unwrap();
    let _ = db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
}

#[tokio::test]
async fn lost_tail_reuploaded_cross_member_bit_identical_and_negatives_refused() {
    let mut relay = Relay::spawn_bin().await;
    let room = relay.create_room().await;
    let bob = room.member(3);
    let sponsor = room.member(3);
    let expire_at = relay.now_s() + 3;
    let leaf = room.sponsored(&sponsor, 3, expire_at + 3600);
    let expiring = room.member_opts(3, 0, expire_at, 0);

    // Bob and the soon-expired author join before the loss, so their chains are
    // in the relay's cap table exactly as a live room would have them.
    let mut b0 = room.connect(&bob).await.unwrap();
    let _s0 = room.connect(&sponsor).await.unwrap();
    let _l0 = room.connect(&leaf).await.unwrap();
    let _e0 = room.connect(&expiring).await.unwrap();
    let mut a0 = room.connect(&room.admin).await.unwrap();

    let mut ops: Vec<(u64, [u8; 32], Vec<u8>)> = vec![];
    for i in 0..2 {
        let ab = op_body(&room.id, ft::OP_DELTA, 0, &room.admin, &rand(), &[], 40);
        let (s, h) = a0.put_op(&ab, 10 + i).await;
        ops.push((s, h, ab));
        let bb = op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 44);
        let (s, h) = b0.put_op(&bb, 20 + i).await;
        ops.push((s, h, bb));
    }
    assert_eq!(ops.len(), 4);
    let data = relay.data_dir();
    relay.kill().await;
    drop(a0);
    drop(b0);
    truncate_tail(&data, &room.id, 4);

    let mut relay2 = Relay::spawn_bin_at(&data).await;
    let room2 = TRoom { id: room.id, admin: room.admin.clone(), ws: relay2.ws.clone(), http: relay2.http.clone() };
    let mut a = room2.connect(&room.admin).await.unwrap();
    assert_eq!(a.head_seq, 0);

    // Alice re-uploads the whole tail in order, including the entries Bob signed. The relay's seq
    // allocation and chain input are the same, so every ack is bit-for-bit the first one.
    for (i, (seq, hash, body)) in ops.iter().enumerate() {
        let (s, h) = a.put_op(body, 100 + i as u32).await;
        assert_eq!((s, h), (*seq, *hash), "re-uploaded entry {i}");
    }
    let db = rusqlite::Connection::open(data.join("relay.db")).unwrap();
    for (seq, hash, body) in &ops {
        let (stored_hash, stored_entry): (Vec<u8>, Vec<u8>) = db
            .query_row("SELECT chain_hash, entry FROM log WHERE room_id=?1 AND seq=?2", rusqlite::params![&room.id[..], *seq as i64], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(stored_hash, hash.to_vec());
        assert_eq!(stored_entry, *body);
    }

    // Bad signature: the cross-member check verifies against the author's stored leaf key.
    let mut bad_sig = ops[1].2.clone();
    *bad_sig.last_mut().unwrap() ^= 1;
    a.send(ft::OP_DELTA, 0, 200, &bad_sig).await;
    a.expect_error(2).await;
    a = room2.connect(&room.admin).await.unwrap();   // AUTH_FAILED closes the socket (5.16)

    // An author cap the relay never saw has no stored chain to verify against.
    let unknown = room.member(3);
    let unknown_op = op_body(&room.id, ft::OP_DELTA, 0, &unknown, &rand(), &[], 32);
    a.send(ft::OP_DELTA, 0, 201, &unknown_op).await;
    a.expect_error(1).await;

    // The expiry of the author leaf is part of the re-upload validation, not only AUTH.
    while relay2.now_s() < expire_at {
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    }
    let expired_op = op_body(&room.id, ft::OP_DELTA, 0, &expiring, &rand(), &[], 32);
    a.send(ft::OP_DELTA, 0, 202, &expired_op).await;
    a.expect_error(1).await;

    // Revoke Bob at epoch 1: a re-upload signed by the revoked author is refused.
    let rec = epoch_record(&room.id, 1, &[0u8; 32], &[bob.cap_id, sponsor.cap_id], &[room.admin.cap_id], &room.admin.sk);
    a.send(ft::EPOCH_ROTATE, 1, 203, &rec).await;
    a.expect(ft::OP_ACK).await;
    a.epoch = 1;
    let bob_late = op_body(&room.id, ft::OP_DELTA, 1, &bob, &rand(), &[], 32);
    a.send(ft::OP_DELTA, 1, 204, &bob_late).await;
    a.expect_error(1).await;
    // U1: the sponsor is an intermediate cert of the leaf's chain. Its revocation voids the leaf too.
    let leaf_late = op_body(&room.id, ft::OP_DELTA, 1, &leaf, &rand(), &[], 32);
    a.send(ft::OP_DELTA, 1, 205, &leaf_late).await;
    a.expect_error(1).await;

    relay2.kill().await;
}

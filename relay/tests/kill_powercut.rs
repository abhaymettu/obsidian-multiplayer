//! KILL power cut: an acked op is durable, and the store asks SQLite for FULL fsyncs.

mod common;

use common::Relay;
use obre1_relay::{store, wire::ft};
use rusqlite::OptionalExtension;
use std::time::Duration;

fn synchronous(path: &std::path::Path) -> i64 {
    let c = store::open(path).unwrap();
    c.query_row("PRAGMA synchronous", [], |r| r.get(0)).unwrap()
}

#[test]
fn store_open_sets_synchronous_full() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("relay.db");
    drop(store::open(&db).unwrap());
    assert_eq!(
        synchronous(&db),
        2,
        "PRAGMA synchronous must read back FULL (2)"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acked_row_survives_unclean_process_loss() {
    let mut relay = Relay::spawn_bin().await;
    let room = relay.create_room().await;
    let mut c = room.connect(&room.admin).await.unwrap();
    let op_id = common::rand();
    let body = common::op_body(&room.id, ft::OP_DELTA, 0, &room.admin, &op_id, &[], 96);
    let (seq, chain) = c.put_op(&body, 7).await;

    // Copy the database and its WAL exactly where they stand when the ack is observed,
    // then kill the relay so no later clean shutdown or checkpoint can repair the copy.
    let snap = tempfile::tempdir().unwrap();
    let data = relay.data_dir();
    for name in ["relay.db", "relay.db-wal", "relay.db-shm"] {
        let src = data.join(name);
        if src.exists() {
            std::fs::copy(&src, snap.path().join(name)).unwrap();
        }
    }
    relay.kill().await;
    tokio::time::sleep(Duration::from_millis(50)).await;

    let db = store::open(&snap.path().join("relay.db")).unwrap();
    let got: Option<Vec<u8>> = db
        .query_row(
            "SELECT entry FROM log WHERE room_id=?1 AND seq=?2",
            rusqlite::params![&room.id[..], seq as i64],
            |r| r.get(0),
        )
        .optional()
        .unwrap();
    assert!(
        got.is_some(),
        "acked op seq {seq} is missing after simulated power loss"
    );
    assert_eq!(got.unwrap(), body, "acked row bytes differ");
    assert_eq!(store::chain_at(&db, &room.id, seq).unwrap(), Some(chain));
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_batch_append_errors_every_waiter_and_refunds_storage() {
    let mut limits = obre1_relay::Limits::default();
    limits.storage_max = 64 * 1024 * 1024;
    let relay = Relay::inproc_with(limits).await;
    let room = relay.create_room().await;
    let mut c1 = room.connect(&room.admin).await.unwrap();
    let mut c2 = room.connect(&room.admin).await.unwrap();
    let sh = relay.sh.as_ref().unwrap();
    let used0 = sh.storage_used();

    // Fault injection without changing production code: an op_ids row with no matching log row.
    // Dedupe misses it (its join finds no entry), but the batch insert hits the op_ids primary key.
    let op_id: [u8; 16] = common::rand();
    {
        let db = sh.db.lock().unwrap();
        db.execute("INSERT INTO op_ids(room_id, op_id, seq) VALUES (?1, ?2, 999999)", rusqlite::params![&room.id[..], &op_id[..]]).unwrap();
    }
    let body = common::op_body(&room.id, ft::OP_DELTA, 0, &room.admin, &op_id, &[], 96);
    c1.send(ft::OP_DELTA, 0, 41, &body).await;
    c2.send(ft::OP_DELTA, 0, 41, &body).await;
    c1.expect_error(12).await;
    c2.expect_error(12).await;
    assert_eq!(sh.storage_used(), used0, "failed append keeps relay-wide storage accounting");

    // The room is not wedged: an independent op is committed and answered after the failed batch.
    let good = common::op_body(&room.id, ft::OP_DELTA, 0, &room.admin, &common::rand(), &[], 32);
    c1.put_op(&good, 42).await;
}

//! KILL-03 relay half: the hash chain is linked, survives a crash and restart, and a client whose view
//! the relay cannot extend (fork, or a relay restored from an older backup, B15) gets plan 3.
mod common;
use common::*;
use obre1_relay::wire::{self, ft};

const Z32: [u8; 32] = [0; 32];

async fn put_n(room: &TRoom, m: &Member, n: u32) -> Vec<(u64, [u8; 32], Vec<u8>)> {
    let mut c = room.connect(m).await.unwrap();
    let (mut s0, mut h0) = (c.head_seq, c.head_hash);
    let mut out = vec![];
    for i in 0..n {
        let body = op_body(&room.id, ft::OP_DELTA, 0, m, &rand(), &[], 48);
        let (s, h) = c.put_op(&body, i).await;
        assert_eq!(s, s0 + 1);
        assert_eq!(h, wire::chain_hash(&h0, s, 0, ft::OP_DELTA, &body));
        (s0, h0) = (s, h);
        out.push((s, h, body));
    }
    out
}

fn copy_db(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for f in ["relay.db", "relay.db-wal", "relay.db-shm"] {
        let p = from.join(f);
        let q = to.join(f);
        let _ = std::fs::remove_file(&q);
        if p.exists() {
            std::fs::copy(&p, &q).unwrap();
        }
    }
}

#[tokio::test]
async fn chain_links_survive_kill_and_restore_gives_plan3() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let snap = dir.path().join("snap");
    let mut r = Relay::spawn_bin_at(&data).await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let first = put_n(&room, &bob, 3).await;
    r.kill().await; // SIGKILL: committed transactions must survive (WAL, synchronous=NORMAL).
    copy_db(&data, &snap);
    let mut r = Relay::spawn_bin_at(&data).await;
    let room = TRoom { ws: r.ws.clone(), http: r.http.clone(), ..room };
    let c = room.connect_from(&bob, 0, 3, first[2].1).await.unwrap();
    assert_eq!((c.plan, c.head_seq, c.head_hash), (1, 3, first[2].1));
    let more = put_n(&room, &bob, 2).await;
    assert_eq!(more[0].0, 4);
    // The whole log replays with each prev_chain_hash equal to the previous chain_hash.
    let a = room.connect(&room.admin).await.unwrap();
    let es: Vec<_> = a.sync.iter().filter(|f| f.t == ft::OP_BATCH).flat_map(|f| batch_entries(&f.body)).collect();
    assert_eq!(es.len(), 5);
    let mut prev = Z32;
    for e in &es {
        assert_eq!(e.prev_chain_hash, prev);
        assert_eq!(e.chain_hash, wire::chain_hash(&prev, e.seq, e.epoch, e.entry_type, &e.entry));
        prev = e.chain_hash;
    }
    // Restore the older snapshot: a client that saw seq 5 is told ROLLBACK (plan 3) and sent no data.
    r.kill().await;
    copy_db(&snap, &data);
    let r = Relay::spawn_bin_at(&data).await;
    let room = TRoom { ws: r.ws.clone(), http: r.http.clone(), ..room };
    let c = room.connect_from(&bob, 0, 5, more[1].1).await.unwrap();
    assert_eq!(c.plan, 3);
    assert_eq!(c.sync.iter().map(|f| f.t).collect::<Vec<_>>(), vec![ft::AUTH_OK, ft::SYNC_DONE]);
    assert_eq!((c.head_seq, c.head_hash), (3, first[2].1));
    // A forked hash at a seq the relay has: plan 3 as well.
    let c = room.connect_from(&bob, 0, 2, first[1].1.map(|x| x ^ 0xff)).await.unwrap();
    assert_eq!(c.plan, 3);
}

#[tokio::test]
async fn online_backup_keeps_seven() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    put_n(&room, &bob, 2).await;
    let sh = r.sh.clone().unwrap();
    let mut last = None;
    for i in 0..9 {
        r.advance_ms(1000);
        let p = tokio::task::spawn_blocking({ let sh = sh.clone(); move || sh.backup_now().unwrap() }).await.unwrap();
        assert!(p.exists(), "backup {i}");
        last = Some(p);
    }
    let dir = last.as_ref().unwrap().parent().unwrap();
    let n = std::fs::read_dir(dir).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".db")).count();
    assert_eq!(n, 7);
    let db = rusqlite::Connection::open(last.unwrap()).unwrap();
    let rows: i64 = db.query_row("SELECT COUNT(*) FROM log", [], |x| x.get(0)).unwrap();
    assert_eq!(rows, 2);
}

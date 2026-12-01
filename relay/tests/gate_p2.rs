//! Design-gate findings on P2 (neon, 2026-11-30 03:18, check of 9943f58), one red-first test each.
mod common;
use common::*;
use obre1_relay::room::{Out, SockTx};
use obre1_relay::wire::{self, ft};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

fn tag32(cap: &[u8; 16]) -> [u8; 4] {
    sha(&[b"obmp-peer-v1", cap])[..4].try_into().unwrap()
}

/// C13 / R2 (2.5.1): a sponsored leaf whose tag32 equals that of a different cap in `caps` is ERROR 2.
/// The test meets a 32-bit tag by birthday: 2^17 random human cap_ids, then agent keys until one
/// derived cap_id lands on one of their tags (about 2^15 keys).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sponsored_tag32_collision_refused() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let sponsor = room.member(3);
    let exp = r.now_s() + 3600;
    let sp = sponsor.cap_id;
    let (x, sk) = tokio::task::spawn_blocking(move || {
        let mut tags: HashMap<[u8; 4], [u8; 16]> = HashMap::with_capacity(1 << 17);
        while tags.len() < 1 << 17 {
            let c: [u8; 16] = rand();
            tags.insert(tag32(&c), c);
        }
        loop {
            let sk = key_from(&rand());
            let d = sponsored_cap(&sp, &sk.verifying_key().to_bytes());
            if let Some(x) = tags.get(&tag32(&d)) {
                if *x != d {
                    return (*x, sk);
                }
            }
        }
    })
    .await
    .unwrap();
    // The person holding cap x joins first, so x is in `caps`.
    let hk = key_from(&rand());
    let hc = make_cert(&room.id, &x, &hk.verifying_key().to_bytes(), &rand(), 3, 0, 0, 0, &room.admin.sk);
    let human = Member { sk: hk, cap_id: x, role: 3, chain: [&[1u8][..], &hc].concat() };
    let _h = room.connect(&human).await.expect("human with cap x");
    // Control: an ordinary sponsored agent of the same sponsor joins.
    let _ok = room.connect(&room.sponsored(&sponsor, 3, exp)).await.expect("non-colliding agent");
    let pk = sk.verifying_key().to_bytes();
    let cap = sponsored_cap(&sponsor.cap_id, &pk);
    assert_eq!(tag32(&cap), tag32(&x));
    let c = make_cert(&room.id, &cap, &pk, &rand(), 3, 0, exp, 3, &sponsor.sk);
    let agent = Member { sk, cap_id: cap, role: 3, chain: [&[2u8][..], &c, sponsor.leaf()].concat() };
    assert_eq!(room.connect(&agent).await.err(), Some(Some(2)), "sponsored leaf whose tag32 collides with a person's cap");
}

/// C36 / R3: the room's 300 op/s ceiling (burst 600) holds for people too: 8 people's caps on 16
/// sockets offering 880 op/s are sequenced at most 600 + 300 x window.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn room_ceiling_binds_people() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let t0 = std::time::Instant::now();
    let mut js = vec![];
    for _ in 0..8 {
        let m = room.member(3);
        for _ in 0..2 {
            let c = room.connect(&m).await.unwrap();
            js.push(tokio::spawn(pump(c, m.clone(), 55.0, Duration::from_secs(3), 40)));
        }
    }
    let mut acked = 0;
    for j in js {
        acked += j.await.unwrap().1.acked;
    }
    let window = t0.elapsed().as_secs_f64();
    let cap = 600.0 + 300.0 * window;
    eprintln!("people sequenced {acked} in {window:.2} s, ceiling {cap:.0}");
    assert!((acked as f64) <= cap, "people sequenced {acked} in {window:.2} s, want <= {cap:.0}");
}

/// plain-3: HTTP refuses a chain that differs from the one `caps` holds for its cap_id (NEG-23 over HTTP):
/// a sponsor re-signing its agent's cert with a later expiry keeps the derived cap_id.
#[tokio::test]
async fn http_refuses_conflicting_chain() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let sponsor = room.member(3);
    let a = room.sponsored(&sponsor, 3, r.now_s() + 600);
    let _c = room.connect(&a).await.unwrap();
    let pk = a.sk.verifying_key().to_bytes();
    let c2 = make_cert(&room.id, &a.cap_id, &pk, &rand(), 3, 0, r.now_s() + 86_400, 3, &sponsor.sk);
    let b = Member { sk: a.sk.clone(), cap_id: a.cap_id, role: 3, chain: [&[2u8][..], &c2, sponsor.leaf()].concat() };
    let path = format!("/v1/rooms/{}/blobs/presign-put", b64u(&room.id));
    let body = |_: ()| format!("{{\"blob_id\":\"{}\",\"size\":64}}", b64u(&rand::<16>())).into_bytes();
    assert_eq!(http_send(&r.http, &a, "POST", &path, r.now_s(), body(())).await.status(), 200, "the chain in caps");
    assert_eq!(http_send(&r.http, &b, "POST", &path, r.now_s(), body(())).await.status(), 401, "a second chain for the cap_id");
}

fn sock(max: usize, global_max: usize, floor: usize, global: Arc<AtomicUsize>) -> (SockTx, tokio::sync::mpsc::UnboundedReceiver<Out>) {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    (SockTx::new(tx, global, max, global_max, floor), rx)
}

/// plain-4: ERROR 7 is queued even when the socket's queue is at its bound, then the close.
#[test]
fn close_error_never_dropped_at_the_bound() {
    let (s, mut rx) = sock(1000, 1 << 30, 1 << 20, Arc::new(AtomicUsize::new(0)));
    s.send(vec![0u8; 900]);
    s.close_with(7, 3, 0);
    assert!(!s.overflow.load(Ordering::Relaxed), "the close frame overflowed the socket");
    let mut got = vec![];
    while let Ok(o) = rx.try_recv() {
        got.push(match o {
            Out::Frame(q) if q.f.len() == 900 => "filler".into(),
            Out::Frame(q) => format!("frame {}", parse(&q.f).err_code().map(|c| c.to_string()).unwrap_or_default()),
            Out::Close => "close".into(),
            Out::Sync(_) => "sync".into(),
        });
    }
    assert_eq!(got, vec!["filler".to_string(), "frame 7".into(), "close".into()]);
}

/// plain-5: past the relay-wide bound plus an eighth, a socket that already holds queued bytes is
/// severed even under the 1 MiB floor (hundreds of sockets each under the floor cannot pass 192 MiB).
#[test]
fn global_hard_ceiling_ignores_the_floor() {
    let global = Arc::new(AtomicUsize::new(0));
    let (s, _rx) = sock(8 << 20, 10 << 20, 1 << 20, global.clone());
    s.send(vec![0u8; 1000]);
    global.fetch_add(12 << 20, Ordering::Relaxed);
    s.send(vec![0u8; 1000]);
    assert!(s.overflow.load(Ordering::Relaxed), "a backlogged socket under the floor kept queueing past the hard ceiling");
    // A socket with nothing queued still gets its frame (a live reader is not cut for others' backlog).
    let (idle, _rx2) = sock(8 << 20, 10 << 20, 1 << 20, global.clone());
    idle.send(vec![0u8; 1000]);
    assert!(!idle.overflow.load(Ordering::Relaxed));
}

/// plain-7: a cert with expires_at = u64::MAX (legal) authenticates and writes; no panic in the socket task.
#[tokio::test]
async fn max_expiry_cert_does_not_panic() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let m = room.member_opts(3, 0, u64::MAX, 0);
    let mut c = room.connect(&m).await.expect("auth");
    let (seq, _) = c.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &m, &rand(), &[], 40), 1).await;
    assert_eq!(seq, 1);
}

/// plain-8: before the live SYNC_CHECKPOINT, a socket that never saw the author's cap gets CAP_CERTS for it.
#[tokio::test]
async fn live_checkpoint_sends_author_cap_first() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let (bob, dave, carol) = (room.member(3), room.member(3), room.member(3));
    let mut b = room.connect(&bob).await.unwrap();
    let mut hs = vec![[0u8; 32]];
    for i in 0..3u32 {
        hs.push(b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), i).await.1);
    }
    let mut c = room.connect(&carol).await.unwrap();
    let mut d = room.connect(&dave).await.unwrap();
    let (id, blob, dig) = (rand::<16>(), rand::<32>().repeat(4), rand::<32>());
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&id));
    assert_eq!(http_send(&r.http, &dave, "PUT", &path, r.now_s(), blob.clone()).await.status(), 201);
    d.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, &[0; 16], 2, &hs[2], &dig, &blob, &dave)).await;
    let f1 = c.recv().await.unwrap();
    assert_eq!(f1.t, ft::CAP_CERTS, "carol: first frame 0x{:02x}, want CAP_CERTS for the author", f1.t);
    assert!(cap_cert_ids(&f1.body).contains(&dave.cap_id));
    assert_eq!(f1.req, 0, "pushed CAP_CERTS keeps request_id 0 (plain-9)");
    assert_eq!(c.recv().await.unwrap().t, ft::SYNC_CHECKPOINT);
    assert_eq!(c.recv().await.unwrap().t, ft::CHECKPOINT_STATUS);
    let _ = wire::be16;
}

/// C39 (AINV-06): at most max_resident_rooms rooms are resident; past it a new room is refused
/// (ERROR ROOM_NOT_FOUND at join, retried later) until an unpinned room leaves.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resident_rooms_hard_cap() {
    let mut l = obre1_relay::Limits::default();
    l.max_resident_rooms = 2;
    let r = Relay::inproc_with(l).await;
    let rooms = [r.create_room().await, r.create_room().await, r.create_room().await];
    let sh = r.sh.clone().unwrap();
    // POST /v1/rooms may leave rooms resident; let the cap start from what the sockets pin.
    let a = rooms[0].connect(&rooms[0].admin).await.unwrap();
    let _b = rooms[1].connect(&rooms[1].admin).await.unwrap();
    assert!(sh.open_rooms() <= 2, "resident rooms {}", sh.open_rooms());
    assert!(rooms[2].connect(&rooms[2].admin).await.is_err(), "a third room loaded past max_resident_rooms 2");
    drop(a);
    let t = std::time::Instant::now();
    loop {
        if rooms[2].connect(&rooms[2].admin).await.is_ok() {
            break;
        }
        assert!(t.elapsed() < Duration::from_secs(3), "room 3 never loaded after room 1 was unpinned");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(sh.open_rooms() <= 2);
}

/// plain-9 (driver ruling 2026-11-30 05:01): a CAP_CERTS reply to CAP_QUERY echoes the query's
/// request_id; a pushed CAP_CERTS (join sync, op fanout, live checkpoint author) keeps request_id 0,
/// so a client never takes a pushed partial list for the reply to its pending query.
#[tokio::test]
async fn cap_certs_reply_echoes_request_id_push_keeps_zero() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let (bob, carol, dave) = (room.member(3), room.member(2), room.member(3));
    let mut b = room.connect(&bob).await.unwrap();
    b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), 5).await;
    // Join sync: carol gets bob's cap pushed before his entry.
    let mut c = room.connect(&carol).await.unwrap();
    let pushed: Vec<_> = c.sync.iter().filter(|f| f.t == ft::CAP_CERTS).collect();
    assert!(pushed.iter().any(|f| cap_cert_ids(&f.body).contains(&bob.cap_id)), "join sync carries bob's cap");
    for f in pushed {
        assert_eq!(f.req, 0, "join-sync CAP_CERTS request_id");
    }
    // Fanout: dave's first op pushes his cap to bob and carol.
    let mut d = room.connect(&dave).await.unwrap();
    d.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &dave, &rand(), &[], 40), 7).await;
    let f = b.next_skipping(ft::CAP_CERTS).await.unwrap();
    assert!(cap_cert_ids(&f.body).contains(&dave.cap_id));
    assert_eq!(f.req, 0, "fanout CAP_CERTS request_id");
    // Replies echo: n == 0 (all caps) and named cap_ids.
    c.drain().await;
    c.send(ft::CAP_QUERY, 0, 42, &0u16.to_be_bytes()).await;
    let f = c.expect(ft::CAP_CERTS).await;
    let mut ids = cap_cert_ids(&f.body);
    ids.sort();
    let mut want = vec![bob.cap_id, carol.cap_id, dave.cap_id];
    want.sort();
    assert_eq!(ids, want);
    assert_eq!(f.req, 42, "CAP_QUERY n=0 reply request_id");
    c.send(ft::CAP_QUERY, 0, 0xDEAD_BEEF, &[&1u16.to_be_bytes()[..], &bob.cap_id].concat()).await;
    let f = c.expect(ft::CAP_CERTS).await;
    assert_eq!(cap_cert_ids(&f.body), vec![bob.cap_id]);
    assert_eq!(f.req, 0xDEAD_BEEF, "CAP_QUERY named reply request_id");
}

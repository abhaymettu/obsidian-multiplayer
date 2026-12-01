//! Memory inside 512 MB (Abhay 2026-11-29 22:31, docs/design/BUILD-2.md "Memory inside 512 MB"):
//! thousands of sockets over 1,000 rooms, idle room eviction and reload, a stalled reader closed and
//! caught up, the relay-wide outbound bound, and join syncs of a large room streamed.
mod common;
use common::*;
use obre1_relay::wire::{self, ft};
use std::sync::Arc;
use std::time::Duration;

const MIB: u64 = 1024 * 1024;

/// (VmRSS, VmHWM) of a process in bytes.
fn rss(pid: u32) -> (u64, u64) {
    let s = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let field = |k: &str| s.lines().find(|l| l.starts_with(k)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).unwrap() * 1024;
    (field("VmRSS:"), field("VmHWM:"))
}

fn mib(b: u64) -> f64 {
    b as f64 / MIB as f64
}

/// Serialise this file's tests: two of them read the RSS of a spawned relay and load the box.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Joined {
    clients: Vec<Client>,
}

/// One room with an admin, a reader and a writer connected; the writer has one op sequenced.
async fn populated_room(r: &Relay) -> (TRoom, Member, Joined) {
    let room = r.create_room().await;
    let bob = room.member(3);
    let carol = room.member(3);
    let a = room.connect(&room.admin).await.expect("admin joins");
    let c = room.connect(&carol).await.expect("reader joins");
    let mut b = room.connect(&bob).await.expect("writer joins");
    let (seq, _) = b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 512), 1).await;
    assert_eq!(seq, 1);
    (room, bob, Joined { clients: vec![a, c, b] })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn thousand_rooms_three_thousand_sockets_then_idle_eviction() {
    let _g = SERIAL.lock().await;
    let r = Arc::new(Relay::spawn_bin_with(&[("OBRE1_ROOM_IDLE_MS", "1500")]).await);
    let pid = r.pid().unwrap();
    let (rss0, _) = rss(pid);
    let sem = Arc::new(tokio::sync::Semaphore::new(32));
    let mut set = tokio::task::JoinSet::new();
    for _ in 0..1000 {
        let (r, sem) = (r.clone(), sem.clone());
        set.spawn(async move {
            let _p = sem.acquire().await.unwrap();
            populated_room(&r).await
        });
    }
    let mut rooms = vec![];
    while let Some(x) = set.join_next().await {
        rooms.push(x.unwrap());
    }
    // Every reader got its room's op as OP_FANOUT (sample of 20).
    for (_, _, j) in rooms.iter_mut().take(20) {
        let f = j.clients[1].next_skipping(ft::OP_FANOUT).await.expect("fanout");
        assert_eq!(f.t, ft::OP_FANOUT);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (rss1, hwm1) = rss(pid);
    let socks: usize = rooms.iter().map(|(_, _, j)| j.clients.len()).sum();
    println!("1,000 rooms, {socks} sockets: relay RSS {:.1} MiB (start {:.1}, peak {:.1})", mib(rss1), mib(rss0), mib(hwm1));
    assert_eq!(socks, 3000);
    assert!(rss1 < 200 * MIB, "RSS {:.1} MiB with 3,000 sockets", mib(rss1));
    // Everyone leaves; after the idle window the room actors and their SQLite handles are gone.
    let keep: Vec<(TRoom, Member)> = rooms.drain(..).take(5).map(|(t, m, _)| (t, m)).collect();
    tokio::time::sleep(Duration::from_millis(4500)).await;
    let (rss2, _) = rss(pid);
    println!("after leave + idle eviction: relay RSS {:.1} MiB", mib(rss2));
    assert!(rss2 < rss0 + (rss1 - rss0) / 2, "RSS {:.1} MiB after eviction (start {:.1}, loaded {:.1})", mib(rss2), mib(rss0), mib(rss1));
    // An evicted room reloads from SQLite: the writer rejoins at its head and appends seq 2.
    for (room, bob) in &keep {
        let mut c = Client::open(&room.ws_url(), room.id).await;
        c.auth(bob, 0, 0, [0; 32]).await.expect("rejoin after eviction");
        assert_eq!(c.head_seq, 1);
        let (seq, _) = c.put_op(&op_body(&room.id, ft::OP_DELTA, 0, bob, &rand(), &[], 64), 2).await;
        assert_eq!(seq, 2);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn idle_room_evicted_and_reloaded_without_a_gap_under_churn() {
    let _g = SERIAL.lock().await;
    let r = Relay::inproc_with(obre1_relay::Limits { room_idle_ms: 40, ..Default::default() }).await;
    let sh = r.sh.clone().unwrap();
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut head = (0u64, [0u8; 32]);
    for i in 0..60u32 {
        let mut c = room.connect_from(&bob, 0, head.0, head.1).await.expect("join");
        assert_eq!((c.head_seq, c.head_hash), head, "iteration {i}: head after reload");
        head = c.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 64), i).await;
        assert_eq!(head.0, i as u64 + 1);
        drop(c);
        // Joins land before, at and after the idle boundary.
        tokio::time::sleep(Duration::from_millis([0, 20, 40, 60, 120][i as usize % 5])).await;
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while sh.open_rooms() > 0 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(sh.open_rooms(), 0, "idle room actor still running");
    // HTTP reloads it too (a presign is answered by the reloaded actor).
    let path = format!("/v1/rooms/{}/blobs/presign-put", b64u(&room.id));
    let req = serde_json::to_vec(&serde_json::json!({"blob_id": b64u(&rand::<16>()), "size": 10})).unwrap();
    assert_eq!(http_send(&r.http, &bob, "POST", &path, r.now_s(), req).await.status(), 200);
    let mut c = room.connect_from(&bob, 0, head.0, head.1).await.expect("join after HTTP reload");
    assert_eq!(c.head_seq, 60);
    assert_eq!(c.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 64), 99).await.0, 61);
}

/// A writer sends `n` ops of `ct` bytes, each once `dave` (slow, 20 ms a frame, but keeping up) has
/// every earlier one; `carol` never reads until the end.
/// Returns carol's frames up to her close, the writer's acks, and the room.
async fn stalled_reader_case(limits: obre1_relay::Limits, n: u32, ct: usize) {
    let r = Relay::inproc_with(limits).await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let carol = room.member(1);
    let dave = room.member(1);
    let mut c = room.connect(&carol).await.unwrap();
    let mut d = room.connect(&dave).await.unwrap();
    let mut b = room.connect(&bob).await.unwrap();
    let (ptx, mut prx) = tokio::sync::watch::channel(0usize);
    let reader = tokio::spawn(async move {
        let mut seqs = vec![];
        while seqs.len() < n as usize {
            // A slow but healthy reader (design-gate U1: on a loaded box the healthy reader lagged).
            tokio::time::sleep(Duration::from_millis(20)).await;
            let f = d.next_skipping(ft::OP_FANOUT).await.expect("healthy reader keeps its socket");
            seqs.push(fanout_entry(&f.body).seq);
            ptx.send_replace(seqs.len());
        }
        seqs
    });
    for i in 0..n {
        // The healthy reader keeps up (it has every earlier op); carol reads nothing.
        tokio::time::timeout(Duration::from_secs(20), prx.wait_for(|g| *g >= i as usize)).await.expect("healthy reader took every earlier op").expect("healthy reader lost its socket");
        let (seq, _) = b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], ct), i).await;
        assert_eq!(seq, i as u64 + 1, "writer acked in order");
    }
    let seqs = reader.await.unwrap();
    assert_eq!(seqs, (1..=n as u64).collect::<Vec<_>>(), "healthy reader got every op, in order");
    // Carol now reads: the fanouts that reached her are contiguous from 1, then the socket is closed.
    let mut got: Vec<wire::SeqEntry> = vec![];
    let end = loop {
        match c.recv_within(Duration::from_secs(5)).await {
            Ok(f) if f.t == ft::OP_FANOUT => got.push(fanout_entry(&f.body)),
            Ok(_) => continue,
            Err(e) => break e,
        }
    };
    assert!(matches!(end, End::Closed), "stalled reader was closed, not left open");
    assert!(got.len() < n as usize, "stalled reader was closed before the end ({} of {n})", got.len());
    for (k, e) in got.iter().enumerate() {
        assert_eq!(e.seq, k as u64 + 1, "no frame dropped from what reached the stalled reader");
    }
    // She reconnects from her last seq and catches up to the head with no gap.
    let (last, last_h) = got.last().map(|e| (e.seq, e.chain_hash)).unwrap_or((0, [0; 32]));
    let c2 = room.connect_from(&carol, 0, last, last_h).await.expect("rejoin");
    let mut tail = vec![];
    for f in &c2.sync {
        if f.t == ft::OP_BATCH {
            tail.extend(batch_entries(&f.body).into_iter().map(|e| e.seq));
        }
    }
    assert_eq!(tail, (last + 1..=n as u64).collect::<Vec<_>>(), "catch-up after the close");
    assert_eq!(c2.head_seq, n as u64);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stalled_reader_closed_past_its_bound_and_catches_up() {
    let _g = SERIAL.lock().await;
    let lim = obre1_relay::Limits { op_rate: 10_000.0, op_burst: 10_000.0, ..Default::default() };
    stalled_reader_case(obre1_relay::Limits { outbound_max: 2 * MIB as usize, ..lim }, 80, 512 * 1024).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_wide_outbound_bound_closes_the_stalled_reader() {
    let _g = SERIAL.lock().await;
    let lim = obre1_relay::Limits { op_rate: 10_000.0, op_burst: 10_000.0, ..Default::default() };
    stalled_reader_case(obre1_relay::Limits { outbound_max: 512 * MIB as usize, outbound_global_max: 4 * MIB as usize, ..lim }, 80, 512 * 1024).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn six_concurrent_joins_of_a_48_mib_room_are_streamed() {
    let _g = SERIAL.lock().await;
    let r = Relay::spawn_bin().await;
    let pid = r.pid().unwrap();
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    for i in 0..48u32 {
        b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 1024 * 1024 - 256), i).await;
    }
    drop(b);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (rss0, _) = rss(pid);
    let mut set = tokio::task::JoinSet::new();
    for _ in 0..6 {
        let (url, id, m) = (room.ws_url(), room.id, Member { sk: key_from(&bob.sk.to_bytes()), cap_id: bob.cap_id, role: bob.role, chain: bob.chain.clone() });
        set.spawn(async move {
            let mut c = Client::open(&url, id).await;
            // A slow reader: 30 ms per frame.
            let ch = c.recv().await.unwrap();
            assert_eq!(ch.t, ft::AUTH_CHALLENGE);
            let nonce = &ch.body[..32];
            use ed25519_dalek::Signer;
            let proof = m.sk.sign(&[&b"obre1-auth-v1"[..], &id, nonce, &0u32.to_be_bytes()].concat()).to_bytes();
            c.send(ft::AUTH_RESPONSE, 0, 0, &[&m.chain[..], &proof, &0u32.to_be_bytes(), &0u64.to_be_bytes(), &[0u8; 32]].concat()).await;
            let mut seqs = vec![];
            loop {
                tokio::time::sleep(Duration::from_millis(30)).await;
                let f = c.recv_within(Duration::from_secs(10)).await.expect("sync frame");
                if f.t == ft::OP_BATCH {
                    seqs.extend(batch_entries(&f.body).into_iter().map(|e| e.seq));
                }
                if f.t == ft::SYNC_DONE {
                    return seqs;
                }
            }
        });
    }
    let mut peak = rss0;
    let mut done = 0;
    while done < 6 {
        tokio::select! {
            x = set.join_next() => {
                assert_eq!(x.unwrap().unwrap(), (1..=48).collect::<Vec<u64>>(), "every joiner got the whole log in order");
                done += 1;
            }
            _ = tokio::time::sleep(Duration::from_millis(20)) => { peak = peak.max(rss(pid).0); }
        }
    }
    let grow = peak.saturating_sub(rss0);
    println!("6 slow joins of 48 MiB: relay RSS before {:.1} MiB, peak during {:.1} MiB (sampled every 20 ms), growth {:.1} MiB", mib(rss0), mib(peak), mib(grow));
    assert!(grow < 64 * MIB, "join syncs held {:.1} MiB", mib(grow));
}

/// Design-gate U1: the relay-wide bound counts what is in RAM. A fan-out frame is one buffer however
/// many sockets queue it, so readers that keep up with large ops in a full room are never closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn many_healthy_readers_of_large_fanouts_stay_open() {
    let _g = SERIAL.lock().await;
    let lim = obre1_relay::Limits { op_rate: 10_000.0, op_burst: 10_000.0, outbound_global_max: 2 * MIB as usize, outbound_global_floor: 256 * 1024, ..Default::default() };
    let r = Relay::inproc_with(lim).await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let (n, readers) = (12u32, 8usize);
    let (ptx, prx) = tokio::sync::watch::channel(vec![0usize; readers]);
    let ptx = Arc::new(ptx);
    let mut set = tokio::task::JoinSet::new();
    for k in 0..readers {
        let m = room.member(1);
        let mut d = room.connect(&m).await.unwrap();
        let ptx = ptx.clone();
        set.spawn(async move {
            let mut got = 0usize;
            while got < n as usize {
                let f = d.next_skipping(ft::OP_FANOUT).await.expect("healthy reader keeps its socket");
                got += 1;
                assert_eq!(fanout_entry(&f.body).seq, got as u64);
                ptx.send_modify(|v| v[k] = got);
            }
        });
    }
    let mut b = room.connect(&bob).await.unwrap();
    let mut prx = prx;
    for i in 0..n {
        // Every reader has taken every earlier op: at most this one op is queued per socket.
        tokio::time::timeout(Duration::from_secs(20), prx.wait_for(|v| v.iter().all(|g| *g >= i as usize))).await.expect("every reader took every earlier op").expect("a reader lost its socket");
        let (seq, _) = b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 512 * 1024), i).await;
        assert_eq!(seq, i as u64 + 1);
    }
    while let Some(x) = set.join_next().await {
        x.unwrap();
    }
}

/// Poll `f` every 2 ms until it holds or `d` passes; the time it took, or None.
async fn within(d: Duration, f: impl Fn() -> bool) -> Option<Duration> {
    let t0 = tokio::time::Instant::now();
    while t0.elapsed() < d {
        if f() {
            return Some(t0.elapsed());
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    None
}

/// Design-gate C36/U1 (adcfb3c): a peer whose TCP window stays shut never reads, so the relay's write
/// to it blocks. Past its outbound bound the socket task still ends (its queue and room pin freed)
/// without the peer reading a byte.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shut_window_reader_dropped_past_its_bound_without_reading() {
    let _g = SERIAL.lock().await;
    let lim = obre1_relay::Limits { op_rate: 10_000.0, op_burst: 10_000.0, outbound_max: 2 * MIB as usize, ..Default::default() };
    let r = Relay::inproc_with(lim).await;
    let sh = r.sh.clone().unwrap();
    let room = r.create_room().await;
    let bob = room.member(3);
    let carol = room.member(1);
    let _carol_never_reads = room.connect(&carol).await.unwrap();
    let mut b = room.connect(&bob).await.unwrap();
    let live = sh.live_sockets.clone();
    assert_eq!(live.load(std::sync::atomic::Ordering::Relaxed), 2);
    // 40 MiB of fan-out: past what loopback TCP buffers hold, then past carol's 2 MiB bound.
    for i in 0..80u32 {
        b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 512 * 1024), i).await;
    }
    let out = sh.outbound.clone();
    let gone = within(Duration::from_secs(3), || live.load(std::sync::atomic::Ordering::Relaxed) == 1 && out.load(std::sync::atomic::Ordering::Relaxed) < 64 * 1024).await;
    assert!(gone.is_some(), "shut-window socket still held: {} live, {} bytes queued", live.load(std::sync::atomic::Ordering::Relaxed), out.load(std::sync::atomic::Ordering::Relaxed));
}

/// Design-gate C36 (adcfb3c), KILL-06: a revoked member whose TCP window is shut (the relay's write to
/// it blocked, frames queued behind it) is still dropped within 100 ms of the EPOCH_ROTATE.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shut_window_reader_revoked_dropped_within_100ms() {
    let _g = SERIAL.lock().await;
    // A 16 MiB bound for carol (AINV-06 default is 8 MiB): the case needs frames queued inside it.
    let lim = obre1_relay::Limits { op_rate: 10_000.0, op_burst: 10_000.0, outbound_max: 16 * MIB as usize, ..Default::default() };
    let r = Relay::inproc_with(lim).await;
    let sh = r.sh.clone().unwrap();
    let room = r.create_room().await;
    let bob = room.member(3);
    let carol = room.member(1);
    let _carol_never_reads = room.connect(&carol).await.unwrap();
    let mut b = room.connect(&bob).await.unwrap();
    // 14 MiB: past loopback TCP buffers, inside carol's 16 MiB bound, so her write blocks with frames queued.
    let mut head = (0u64, [0u8; 32]);
    for i in 0..28u32 {
        head = b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 512 * 1024), i).await;
    }
    let out = sh.outbound.clone();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(out.load(std::sync::atomic::Ordering::Relaxed) > MIB as usize, "carol's write is not blocked (nothing queued): the case does not hold");
    let mut a = room.connect_from(&room.admin, 0, head.0, head.1).await.unwrap();
    let live = sh.live_sockets.clone();
    assert_eq!(live.load(std::sync::atomic::Ordering::Relaxed), 3);
    let rec = epoch_record(&room.id, 1, &[0; 32], &[carol.cap_id], &[bob.cap_id, room.admin.cap_id], &room.admin.sk);
    a.send(ft::EPOCH_ROTATE, 1, 0, &rec).await;
    let dt = within(Duration::from_secs(3), || live.load(std::sync::atomic::Ordering::Relaxed) == 2).await;
    assert!(dt.is_some_and(|d| d < Duration::from_millis(100)), "revoked shut-window socket dropped after {dt:?}");
    assert!(within(Duration::from_secs(1), || out.load(std::sync::atomic::Ordering::Relaxed) < 64 * 1024).await.is_some(), "carol's queue still held");
}

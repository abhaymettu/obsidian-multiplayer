//! AKILL-05, relay half (UNIFIED-SPEC 6): an agent swarm never starves people, never bypasses its
//! sponsor's budget, never counts toward a checkpoint quorum, and dies with one revocation, its presigned
//! URLs with it. Mutants (AKILL_MUTANT): perSocketBucketOnly, noHumanReserve, agentCheckpointQuorum,
//! firstOnlyBatchRevoke, statelessPresignAfterRevoke; each turns one test here red.
mod common;
use common::*;
use obre1_relay::wire::{self, ft};
use std::time::Duration;

async fn relay() -> Relay {
    Relay::inproc_with(mutant_limits(obre1_relay::Limits::default())).await
}

fn hour(r: &Relay) -> u64 {
    r.now_s() + 3600
}

/// One person (H_1) on 100 sockets, each under the 60/s socket bucket: the per-cap bucket (120/s,
/// burst 240) holds them all together.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cap_bucket_spans_sockets() {
    let r = relay().await;
    let room = r.create_room().await;
    let h = room.member(3);
    let mut js = vec![];
    let mut cs = vec![];
    for _ in 0..100 {
        cs.push(room.connect(&h).await.unwrap());
    }
    let t0 = std::time::Instant::now();
    for c in cs {
        js.push(tokio::spawn(pump(c, h.clone(), 40.0, Duration::from_secs(3), 40)));
    }
    let mut acked = 0;
    for j in js {
        acked += j.await.unwrap().1.acked;
    }
    let cap = 240.0 + 120.0 * t0.elapsed().as_secs_f64();
    assert!((acked as f64) <= cap, "one cap on 100 sockets sequenced {acked} ops, want <= {cap:.0}");
    assert!(acked >= 400, "the cap still gets its budget: {acked}");
}

/// A sponsor's 16 agents share 120/s (burst 240); the 17th agent socket is ERROR 12.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sponsor_bucket_and_socket_cap() {
    let r = relay().await;
    let room = r.create_room().await;
    let carol = room.member(3);
    let mut js = vec![];
    let t0 = std::time::Instant::now();
    for i in 0..17 {
        let ag = room.sponsored(&carol, 3, hour(&r));
        let c = room.connect(&ag).await;
        if i == 16 {
            assert_eq!(c.err(), Some(Some(12)), "17th agent socket of one sponsor");
            break;
        }
        js.push(tokio::spawn(pump(c.unwrap(), ag, 30.0, Duration::from_secs(3), 40)));
    }
    let mut acked = 0;
    for j in js {
        acked += j.await.unwrap().1.acked;
    }
    // Same invariant as cap_bucket_spans_sockets: admissions are bounded by burst + rate x elapsed.
    // A wall-clock constant is not the spec: the 16 serialized joins each pay a durable commit, so the
    // admission span runs past the 3 s pump window by the connect stagger on a slow disk.
    assert!((acked as f64) <= 240.0 + 120.0 * t0.elapsed().as_secs_f64(), "16 agents of one sponsor sequenced {acked} ops, want <= 240 + 120 x elapsed");
}

/// Four sponsors' 32 agents try 1,280 op/s; the room lets agents take 270/s of its 300/s, so a person
/// typing at 10/s is never limited and keeps p99 <= 25 ms (check_latency).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn people_keep_their_reserve() {
    let r = relay().await;
    let room = r.create_room().await;
    let mut agents = vec![];
    let t0 = std::time::Instant::now();
    for _ in 0..4 {
        let s = room.member(3);
        for _ in 0..8 {
            let ag = room.sponsored(&s, 3, hour(&r));
            let c = room.connect(&ag).await.unwrap();
            agents.push(tokio::spawn(pump(c, ag, 40.0, Duration::from_secs(11), 40)));
        }
    }
    tokio::time::sleep(Duration::from_millis(2500)).await;
    let bob = room.member(3);
    let b = room.connect(&bob).await.unwrap();
    let (_, p) = on_own_thread(pump(b, bob, 10.0, Duration::from_secs(8), 40)).join().unwrap();
    let mut agent_acked = 0;
    for j in agents {
        agent_acked += j.await.unwrap().1.acked;
    }
    let window = t0.elapsed().as_secs_f64();
    let p99 = pct(&p.lat_ms, 0.99);
    eprintln!("bob acked {} limited {} p50 {:.1} p99 {:.1} ms; agents acked {agent_acked}", p.acked, p.limited, pct(&p.lat_ms, 0.5), p99);
    assert_eq!(p.limited, 0, "a person was rate limited while agents flooded");
    assert!(p.other.is_empty() && !p.closed, "{:?}", p.other);
    assert!(p.acked >= 78, "bob acked {}", p.acked);
    check_latency("AKILL-05 person beside 32 flooding agents", &p.lat_ms);
    // 4 sponsors x 120/s would be 480/s; the agents' room share caps them at 270/s (burst 540).
    let cap = 540.0 + window * 270.0;
    assert!((agent_acked as f64) <= cap, "agents sequenced {agent_acked} in {window:.2} s, want <= {cap:.0}");
}

/// E-A3: an agent's ATTEST is ERROR 1 and never counted; a person's attest verifies.
#[tokio::test]
async fn agent_attest_not_counted() {
    let r = relay().await;
    let room = r.create_room().await;
    let (carol, bob) = (room.member(3), room.member(3));
    let ag = room.sponsored(&bob, 3, hour(&r));
    let mut c = room.connect(&carol).await.unwrap();
    let mut hs = vec![[0u8; 32]];
    for i in 0..2u32 {
        hs.push(c.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &carol, &rand(), &[], 40), i).await.1);
    }
    let mut a = room.connect(&ag).await.unwrap();
    let mut b = room.connect(&bob).await.unwrap();
    let (id, blob, dig) = (rand::<16>(), rand::<32>().repeat(4), rand::<32>());
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&id));
    assert_eq!(http_send(&r.http, &ag, "PUT", &path, r.now_s(), blob.clone()).await.status(), 403, "agent checkpoint PUT");
    assert_eq!(http_send(&r.http, &carol, "PUT", &path, r.now_s(), blob.clone()).await.status(), 201);
    c.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, &[0; 16], 2, &hs[2], &dig, &blob, &carol)).await;
    assert_eq!(c.expect(ft::CHECKPOINT_STATUS).await.body, [&id[..], &[1]].concat(), "PROVISIONAL");
    a.drain().await;
    b.drain().await;
    a.send(ft::CHECKPOINT_ATTEST, 0, 7, &attest_body(b"obre1-attest-v1", &room.id, &id, &dig, &ag)).await;
    let f = a.expect(ft::ERROR).await;
    assert_eq!((f.err_code(), f.req), (Some(1), 7), "agent ATTEST");
    assert!(b.quiet_for(Duration::from_millis(300)).await, "an agent attest changed the status");
    b.send(ft::CHECKPOINT_ATTEST, 0, 0, &attest_body(b"obre1-attest-v1", &room.id, &id, &dig, &bob)).await;
    assert_eq!(b.expect(ft::CHECKPOINT_STATUS).await.body, [&id[..], &[2]].concat(), "VERIFIED by a person");
}

async fn presign(r: &Relay, room: &TRoom, m: &Member) -> String {
    let path = format!("/v1/rooms/{}/blobs/presign-put", b64u(&room.id));
    let body = format!("{{\"blob_id\":\"{}\",\"size\":64}}", b64u(&rand::<16>())).into_bytes();
    let res = http_send(&r.http, m, "POST", &path, r.now_s(), body).await;
    assert_eq!(res.status(), 200, "presign-put");
    let v: serde_json::Value = serde_json::from_slice(&res.bytes().await.unwrap()).unwrap();
    format!("{}{}", r.http, v["url"].as_str().unwrap())
}

async fn put(url: &str) -> u16 {
    client().put(url).body(vec![7u8; 64]).send().await.unwrap().status().as_u16()
}

/// One EPOCH_ROTATE revoking 10 streaming agents closes all 10 within 100 ms, sequences none of their
/// ops after it and voids their presigned URLs (AINV-09); revoking their sponsor closes the rest.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn batch_revoke_closes_all_and_voids_presign() {
    let r = relay().await;
    let room = r.create_room().await;
    let (carol, dave, bob) = (room.member(3), room.member(3), room.member(3));
    let cs: Vec<Member> = (0..10).map(|_| room.sponsored(&dave, 3, hour(&r))).collect();
    let rest: Vec<Member> = (0..6).map(|_| room.sponsored(&carol, 3, hour(&r))).collect();
    let mut urls = vec![];
    for m in &cs {
        urls.push(presign(&r, &room, m).await);
    }
    let control = presign(&r, &room, &bob).await;
    let mut pumps = vec![];
    for m in &cs {
        let c = room.connect(m).await.unwrap();
        pumps.push(tokio::spawn(pump(c, m.clone(), 20.0, Duration::from_secs(5), 40)));
    }
    let mut rs = vec![];
    for m in &rest {
        rs.push(room.connect(m).await.unwrap());
    }
    let mut a = room.connect(&room.admin).await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let revoked: Vec<[u8; 16]> = cs.iter().map(|m| m.cap_id).collect();
    let rec1 = epoch_record(&room.id, 1, &[0u8; 32], &revoked, &[], &room.admin.sk);
    let t0 = std::time::Instant::now();
    a.send(ft::EPOCH_ROTATE, 1, 9, &rec1).await;
    let ack = loop {
        let f = a.recv().await.expect("admin socket");
        assert_ne!(f.t, ft::ERROR, "admin got ERROR {:?}", f.err_code());
        if f.t == ft::OP_ACK && f.req == 9 {
            break f;
        }
    };
    let rot_seq = wire::be64(&ack.body[16..]);
    let mut closed = 0;
    for p in pumps {
        let (_, st) = p.await.unwrap();
        if st.closed && st.other.contains(&7) {
            closed += 1;
            let ms = st.closed_at.unwrap().duration_since(t0).as_secs_f64() * 1000.0;
            assert!(ms <= 100.0, "a streaming revoked agent closed {ms:.1} ms after the rotate was sent");
        }
    }
    eprintln!("rotate acked after {:?}", t0.elapsed());
    assert_eq!(closed, 10, "agents closed with ERROR 7 by one batch revoke");
    // A fresh sync: no revoked agent's op sequenced after the rotate.
    let f = room.connect(&bob).await.unwrap();
    let mut late = 0;
    let mut seen = 0;
    for fr in f.sync.iter().filter(|fr| fr.t == ft::OP_BATCH) {
        for e in batch_entries(&fr.body) {
            seen += 1;
            if e.seq > rot_seq && e.cap_id().is_some_and(|c| revoked.contains(&c)) {
                late += 1;
            }
        }
    }
    assert!(seen as u64 >= rot_seq, "fresh sync holds {seen} entries, rotate at seq {rot_seq}");
    assert_eq!(late, 0, "ops of revoked agents sequenced after the rotate");
    for (i, u) in urls.iter().enumerate() {
        assert_eq!(put(u).await, 403, "presigned PUT of revoked agent {i}");
    }
    assert_eq!(put(&control).await, 201, "a person's presigned PUT still works");
    // The sponsor's revocation takes its 6 agents with it.
    let rec2 = epoch_record(&room.id, 2, &wire::sha256(&[&rec1]), &[carol.cap_id], &[], &room.admin.sk);
    a.send(ft::EPOCH_ROTATE, 2, 10, &rec2).await;
    for (i, s) in rs.iter_mut().enumerate() {
        let seen = s.closed_within(Duration::from_millis(100)).await.unwrap_or_else(|_| panic!("agent {i} of revoked sponsor still open"));
        assert!(seen.iter().any(|f| f.err_code() == Some(7)), "agent {i}: {seen:?}");
    }
}

/// AINV-06: an agent cap's op bytes are held to 2 MiB/s (burst 4 MiB) over all its sockets.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agent_bytes_rate() {
    let r = relay().await;
    let room = r.create_room().await;
    let sponsor = room.member(3);
    let ag = room.sponsored(&sponsor, 3, hour(&r));
    let ct = 64 * 1024;
    let t0 = std::time::Instant::now();
    let mut js = vec![];
    for _ in 0..2 {
        let c = room.connect(&ag).await.unwrap();
        js.push(tokio::spawn(pump(c, ag.clone(), 50.0, Duration::from_secs(3), ct)));
    }
    let (mut acked, mut limited) = (0, 0);
    for j in js {
        let p = j.await.unwrap().1;
        acked += p.acked;
        limited += p.limited;
    }
    let mib = (acked as f64) * ct as f64 / (1 << 20) as f64;
    let cap = 4.0 + 2.0 * t0.elapsed().as_secs_f64();
    eprintln!("agent bytes: {acked} ops = {mib:.1} MiB, limited {limited}, cap {cap:.1} MiB");
    assert!(mib <= cap, "one agent cap sequenced {mib:.1} MiB, want <= {cap:.1}");
    assert!(limited > 0 && acked >= 64, "acked {acked} limited {limited}");
}

/// AINV-06: SYNC_REQ is 2/s per socket (burst 4); past it ERROR 4, the socket stays open.
#[tokio::test]
async fn sync_req_rate() {
    let r = relay().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    for i in 1..=12u32 {
        b.send(ft::SYNC_REQ, 0, i, &[0u8; 40]).await;
    }
    let (mut done, mut limited) = (0, 0);
    while let Ok(f) = b.recv_within(Duration::from_millis(500)).await {
        match (f.t, f.err_code()) {
            (ft::SYNC_DONE, _) => done += 1,
            (_, Some(4)) => limited += 1,
            (ft::ERROR, c) => panic!("ERROR {c:?}"),
            _ => {}
        }
    }
    assert!(done <= 5 && limited >= 7 && done + limited == 12, "done {done} limited {limited}");
    b.send(ft::PING, 0, 0, &[1; 8]).await;
    b.expect(ft::PONG).await;
}

/// AINV-06: at most 64 sockets waiting for AUTH per client IP over all rooms (20 per room); the 65th is 429.
#[tokio::test]
async fn preauth_per_ip_over_rooms() {
    let r = relay().await;
    let mut held = vec![];
    for _ in 0..4 {
        let room = r.create_room().await;
        for _ in 0..16 {
            held.push(Client::try_open_as(&room.ws_url(), room.id, Some("10.9.9.9")).await.expect("under the cap"));
        }
    }
    let room = r.create_room().await;
    assert!(Client::try_open_as(&room.ws_url(), room.id, Some("10.9.9.9")).await.is_none(), "65th pre-auth socket of one IP");
    assert!(Client::try_open_as(&room.ws_url(), room.id, Some("10.9.9.8")).await.is_some(), "another IP");
    drop(held);
}

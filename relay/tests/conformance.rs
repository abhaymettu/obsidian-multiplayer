//! SPEC 11 conformance: handshake, plans 1/2/3, append and fan-out, CAP_CERTS before an unseen cap,
//! CAP_QUERY, op_id dedup, stamps, checkpoint CAS. Runs against OBRE1_RELAY_URL when set (the deployed
//! relay, BUILD-1's in-memory relay), else spawns the obre1-relay binary on a free port.
mod common;
use common::*;
use obre1_relay::wire::{self, ft};
use std::time::Duration;
use ed25519_dalek::Signer;

const Z32: [u8; 32] = [0; 32];

#[tokio::test]
async fn handshake_fields_and_empty_sync() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let c = room.connect(&room.admin).await.expect("admin auth");
    let (ep, hs, hh, ck, cks, admin_pub) = c.challenge_head();
    assert_eq!((ep, hs, hh, ck, cks), (0, 0, Z32, [0; 16], 0));
    assert_eq!(admin_pub, room.admin.pubk());
    assert_eq!((c.role, c.plan), (4, 1));
    assert_eq!(c.sync.first().unwrap().t, ft::AUTH_OK);
    assert_eq!(c.sync.last().unwrap().t, ft::SYNC_DONE);
    assert_eq!((c.head_seq, c.head_hash), (0, Z32));
    // A second validly signed POST of the same room id: 409 (5.15).
    let apub = room.admin.pubk();
    let sig = room.admin.sk.sign(&[&b"obre1-room-create-v1"[..], &room.id, &apub].concat()).to_bytes();
    let body = [&room.id[..], &apub, &sig].concat();
    let st = client().post(format!("{}/v1/rooms", r.http)).body(body).send().await.unwrap().status();
    assert_eq!(st, 409);
    // A bad signature is refused (the status is spec-silent: any 4xx).
    let mut body = room.id.to_vec();
    body.extend_from_slice(&[0u8; 96]);
    let st = client().post(format!("{}/v1/rooms", r.http)).body(body).send().await.unwrap().status();
    assert!(st.is_client_error(), "{st}");
}

#[tokio::test]
async fn wrong_proof_and_unknown_room_refused() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    // Proof signed by another key: ERROR 2 and close.
    let imposter = Member { sk: key_from(&rand()), cap_id: bob.cap_id, role: 3, chain: bob.chain.clone() };
    assert_eq!(room.connect(&imposter).await.err(), Some(Some(2)));
    // Unknown room: ERROR 9.
    let other = TRoom { id: rand(), admin: room.member(4), ws: room.ws.clone(), http: room.http.clone() };
    let mut c = Client::open(&other.ws_url(), other.id).await;
    assert_eq!(c.recv().await.and_then(|f| f.err_code()), Some(9));
}

#[tokio::test]
async fn append_ack_fanout_capcerts_dedup() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let mut a = room.connect(&room.admin).await.unwrap();
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    let op1 = op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 64);
    let (s1, h1) = b.put_op(&op1, 100).await;
    assert_eq!(s1, 1);
    assert_eq!(h1, wire::chain_hash(&Z32, 1, 0, ft::OP_DELTA, &op1));
    // Admin has not been sent bob's cap: CAP_CERTS comes before the OP_FANOUT.
    let cc = a.expect(ft::CAP_CERTS).await;
    assert_eq!(cap_cert_ids(&cc.body), vec![bob.cap_id]);
    let f = a.expect(ft::OP_FANOUT).await;
    let e = fanout_entry(&f.body);
    assert_eq!((e.seq, e.prev_chain_hash, e.chain_hash, e.entry_type, e.epoch), (1, Z32, h1, ft::OP_DELTA, 0));
    assert_eq!(e.entry, op1);
    // Second op from bob: no second CAP_CERTS.
    let op2 = op_body(&room.id, ft::OP_COMMENT, 0, &bob, &rand(), &[wire::sha256(&[&op1])], 32);
    b.send(ft::OP_COMMENT, 0, 101, &op2).await;
    let ack = b.expect(ft::OP_ACK).await;
    assert_eq!(wire::be64(&ack.body[16..]), 2);
    let f2 = a.expect(ft::OP_FANOUT).await;
    let e2 = fanout_entry(&f2.body);
    assert_eq!((e2.seq, e2.prev_chain_hash, e2.entry_type), (2, h1, ft::OP_COMMENT));
    // Dedup: the same op_id again is acked with the original seq and not fanned out.
    let (s1b, h1b) = b.put_op(&op1, 102).await;
    assert_eq!((s1b, h1b), (1, h1));
    assert!(a.quiet_for(Duration::from_millis(300)).await, "duplicate fanned out");
    // Own ops are not fanned back to the sender.
    assert!(b.quiet_for(Duration::from_millis(100)).await);
}

#[tokio::test]
async fn plan1_tail_plan3_rollback_and_sync_req() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    let mut hashes = vec![Z32];
    for i in 0..3u32 {
        let (s, h) = b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), i).await;
        assert_eq!(s, i as u64 + 1);
        hashes.push(h);
    }
    // Plan 1 from 0: CAP_CERTS (bob unseen by admin) then OP_BATCH of all three.
    let a = room.connect(&room.admin).await.unwrap();
    assert_eq!(a.plan, 1);
    let types: Vec<u8> = a.sync.iter().map(|f| f.t).collect();
    assert_eq!(types, vec![ft::AUTH_OK, ft::CAP_CERTS, ft::OP_BATCH, ft::SYNC_DONE]);
    let es = batch_entries(&a.sync[2].body);
    assert_eq!(es.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![1, 2, 3]);
    assert_eq!(es[2].chain_hash, hashes[3]);
    assert_eq!((a.head_seq, a.head_hash), (3, hashes[3]));
    // Plan 1 from seq 2 with the right hash: only seq 3, after CAP_CERTS with bob's own cap (5.6 step 4:
    // every cap with an entry in what follows; the socket has not been sent it, 5.19).
    let b2 = room.connect_from(&bob, 0, 2, hashes[2]).await.unwrap();
    let types: Vec<u8> = b2.sync.iter().map(|f| f.t).collect();
    assert_eq!(types, vec![ft::AUTH_OK, ft::CAP_CERTS, ft::OP_BATCH, ft::SYNC_DONE]);
    assert_eq!(cap_cert_ids(&b2.sync[1].body), vec![bob.cap_id]);
    assert_eq!(batch_entries(&b2.sync[2].body).iter().map(|e| e.seq).collect::<Vec<_>>(), vec![3]);
    // Up to date: no data.
    let b3 = room.connect_from(&bob, 0, 3, hashes[3]).await.unwrap();
    assert_eq!(b3.sync.iter().map(|f| f.t).collect::<Vec<_>>(), vec![ft::AUTH_OK, ft::SYNC_DONE]);
    // Plan 3: a hash the relay never issued, or a seq past the head.
    for (seq, h) in [(2u64, [9u8; 32]), (9, hashes[3])] {
        let c = room.connect_from(&bob, 0, seq, h).await.unwrap();
        assert_eq!(c.plan, 3);
        assert_eq!(c.sync.iter().map(|f| f.t).collect::<Vec<_>>(), vec![ft::AUTH_OK, ft::SYNC_DONE]);
        assert_eq!(c.head_seq, 3);
    }
    // SYNC_REQ from 1 on a live socket.
    let mut c = room.connect_from(&bob, 0, 3, hashes[3]).await.unwrap();
    c.send(ft::SYNC_REQ, 0, 7, &[&1u64.to_be_bytes()[..], &hashes[1]].concat()).await;
    let ob = c.expect(ft::OP_BATCH).await;
    assert_eq!(batch_entries(&ob.body).iter().map(|e| e.seq).collect::<Vec<_>>(), vec![2, 3]);
    c.expect(ft::SYNC_DONE).await;
}

#[tokio::test]
async fn cap_query_all_and_named() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let carol = room.member(2);
    let _b = room.connect(&bob).await.unwrap();
    let _c = room.connect(&carol).await.unwrap();
    let mut a = room.connect(&room.admin).await.unwrap();
    a.send(ft::CAP_QUERY, 0, 1, &0u16.to_be_bytes()).await;
    let f = a.expect(ft::CAP_CERTS).await;
    assert_eq!(f.req, 1, "CAP_CERTS reply echoes CAP_QUERY request_id (plain-9)");
    let mut ids = cap_cert_ids(&f.body);
    ids.sort();
    let mut want = vec![room.admin.cap_id, bob.cap_id, carol.cap_id];
    want.sort();
    assert_eq!(ids, want);
    a.send(ft::CAP_QUERY, 0, 2, &[&1u16.to_be_bytes()[..], &carol.cap_id].concat()).await;
    let f = a.expect(ft::CAP_CERTS).await;
    assert_eq!((cap_cert_ids(&f.body), f.req), (vec![carol.cap_id], 2));
    // Size mismatch: ERROR 5.
    a.send(ft::CAP_QUERY, 0, 3, &[&2u16.to_be_bytes()[..], &carol.cap_id].concat()).await;
    a.expect_error(5).await;
}

#[tokio::test]
async fn stamps_lww_fanout_and_sync() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    let mut a = room.connect(&room.admin).await.unwrap();
    let (dt, f1): ([u8; 16], [u8; 16]) = (rand(), rand());
    let s1 = stamp_body(&dt, &f1, 0);
    let s2 = stamp_body(&dt, &f1, 0);
    let s3 = stamp_body(&dt, &f1, 1);
    for s in [&s1, &s2, &s3] {
        b.send(ft::STAMP_PUT, 0, 0, s).await;
        assert_eq!(a.expect(ft::STAMP_FANOUT).await.body, *s);
    }
    // A new socket gets the latest record per (device_tag, file_tag, slot): s2 and s3.
    let c = room.connect(&room.admin).await.unwrap();
    let mut got: Vec<Vec<u8>> = c.sync.iter().filter(|f| f.t == ft::STAMP_FANOUT).map(|f| f.body.clone()).collect();
    got.sort();
    let mut want = vec![s2.clone(), s3.clone()];
    want.sort();
    assert_eq!(got, want);
    // READ caps cannot stamp.
    let mut l = room.connect(&room.link()).await.unwrap();
    l.send(ft::STAMP_PUT, 0, 0, &s1).await;
    l.expect_error(1).await;
}

#[tokio::test]
async fn checkpoint_cas_and_plan2() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    let mut hs = vec![Z32];
    for i in 0..3u32 {
        hs.push(b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), i).await.1);
    }
    let blob = rand::<64>().repeat(16);
    let id: [u8; 16] = rand();
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&id));
    assert_eq!(http_send(&r.http, &room.admin, "PUT", &path, r.now_s(), blob.clone()).await.status(), 201);
    let digest: [u8; 32] = rand();
    // CAS conflict: wrong prev, wrong covers hash.
    let mut a = room.connect_from(&room.admin, 0, 3, hs[3]).await.unwrap();
    a.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, &[1; 16], 2, &hs[2], &digest, &blob, &room.admin)).await;
    a.expect_error(6).await;
    a.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, &[0; 16], 2, &hs[1], &digest, &blob, &room.admin)).await;
    a.expect_error(6).await;
    // Good commit by ADMIN: VERIFIED at once, broadcast to all.
    a.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, &[0; 16], 2, &hs[2], &digest, &blob, &room.admin)).await;
    let st = a.expect(ft::CHECKPOINT_STATUS).await;
    assert_eq!(st.body, [&id[..], &[2]].concat());
    assert_eq!(b.expect(ft::CHECKPOINT_STATUS).await.body, st.body);
    // Same id again: conflict.
    a.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, &[0; 16], 2, &hs[2], &digest, &blob, &room.admin)).await;
    a.expect_error(6).await;
    // Plan 2: a client behind covers_seq gets SYNC_CHECKPOINT then the tail after it.
    let c = room.connect(&bob).await.unwrap();
    assert_eq!(c.plan, 2);
    let types: Vec<u8> = c.sync.iter().map(|f| f.t).collect();
    assert_eq!(types, vec![ft::AUTH_OK, ft::CAP_CERTS, ft::SYNC_CHECKPOINT, ft::OP_BATCH, ft::SYNC_DONE]);
    assert_eq!(c.sync[2].body[0], 2);
    assert_eq!(&c.sync[2].body[1 + 37..1 + 53], &id);
    assert_eq!(batch_entries(&c.sync[3].body).iter().map(|e| e.seq).collect::<Vec<_>>(), vec![3]);
    // The blob reads back over GET.
    let got = http_send(&r.http, &bob, "GET", &path, r.now_s(), vec![]).await;
    assert_eq!(got.status(), 200);
    assert_eq!(got.bytes().await.unwrap().to_vec(), blob);
}

/// BUILD-3 blocker regression (SPEC 5.6 step 4, 5.19): a peer that never saw the checkpoint's author
/// joins a room whose active checkpoint is VERIFIED and gets the author's CapCert chain before
/// SYNC_CHECKPOINT, so it can verify the header signature.
#[tokio::test]
async fn fresh_joiner_gets_checkpoint_author_chain_before_sync_checkpoint() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let (bob, carol, dave) = (room.member(3), room.member(3), room.member(1));
    let mut b = room.connect(&bob).await.unwrap();
    let mut c = room.connect(&carol).await.unwrap();
    let mut hs = vec![Z32];
    for i in 0..3u32 {
        hs.push(b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), i).await.1);
    }
    // Carol (WRITE) commits covering the head: PROVISIONAL; Bob attests: VERIFIED.
    let (id, blob, dig) = (rand::<16>(), rand::<32>().repeat(8), rand::<32>());
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&id));
    assert_eq!(http_send(&r.http, &carol, "PUT", &path, r.now_s(), blob.clone()).await.status(), 201);
    c.send(ft::CHECKPOINT_COMMIT, 0, 0, &ckpt_commit_body(&room.id, 0, &id, &[0; 16], 3, &hs[3], &dig, &blob, &carol)).await;
    assert_eq!(c.next_skipping(ft::CHECKPOINT_STATUS).await.unwrap().body, [&id[..], &[1]].concat());
    b.send(ft::CHECKPOINT_ATTEST, 0, 0, &attest_body(b"obre1-attest-v1", &room.id, &id, &dig, &bob)).await;
    assert_eq!(c.next_skipping(ft::CHECKPOINT_STATUS).await.unwrap().body, [&id[..], &[2]].concat());
    // Dave never connected before and Carol authored no log entry.
    let d = room.connect(&dave).await.unwrap();
    assert_eq!(d.plan, 2);
    let types: Vec<u8> = d.sync.iter().map(|f| f.t).collect();
    let ck = types.iter().position(|&t| t == ft::SYNC_CHECKPOINT).expect("SYNC_CHECKPOINT");
    assert_eq!(d.sync[ck].body[0], 2, "VERIFIED");
    assert_eq!(&d.sync[ck].body[1 + 37..1 + 53], &id);
    let before: Vec<[u8; 16]> = d.sync[..ck].iter().filter(|f| f.t == ft::CAP_CERTS).flat_map(|f| cap_cert_ids(&f.body)).collect();
    assert!(before.contains(&carol.cap_id), "author chain before SYNC_CHECKPOINT: {types:?}");
    assert_eq!(types.last(), Some(&ft::SYNC_DONE));
}

/// BUILD-3 report B: a checkpoint commit covering an EPOCH_ROTATE, sent as soon as the rotate is
/// sequenced, is accepted every time (no relay-side race between the blob PUT, the rotate and the CAS).
#[tokio::test]
async fn checkpoint_commit_right_after_rotate_is_accepted() {
    let r = Relay::target().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let mut b = room.connect(&bob).await.unwrap();
    let mut a = room.connect(&room.admin).await.unwrap();
    b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), 1).await;
    let (mut prev_rec, mut prev_ck) = (Z32, [0u8; 16]);
    for epoch in 1..=8u32 {
        let rec = epoch_record(&room.id, epoch, &prev_rec, &[], &[bob.cap_id, room.admin.cap_id], &room.admin.sk);
        a.send(ft::EPOCH_ROTATE, epoch, 0, &rec).await;
        // The rotate comes back to the sender (OP_FANOUT, or OP_ACK carrying seq and chain hash).
        let (seq, ch) = loop {
            let f = a.recv().await.expect("rotate reply");
            match f.t {
                ft::OP_FANOUT => {
                    let e = fanout_entry(&f.body);
                    if e.entry_type != ft::EPOCH_ROTATE {
                        continue;
                    }
                    assert_eq!(e.epoch, epoch);
                    break (e.seq, e.chain_hash);
                }
                ft::OP_ACK => break (u64::from_be_bytes(f.body[16..24].try_into().unwrap()), f.body[24..56].try_into().unwrap()),
                ft::ERROR => panic!("rotate {epoch}: ERROR {:?}", f.err_code()),
                _ => {}
            }
        };
        let (id, blob, dig) = (rand::<16>(), rand::<32>().repeat(8), rand::<32>());
        let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&id));
        assert_eq!(http_send(&r.http, &room.admin, "PUT", &path, r.now_s(), blob.clone()).await.status(), 201);
        a.send(ft::CHECKPOINT_COMMIT, epoch, 0, &ckpt_commit_body(&room.id, epoch, &id, &prev_ck, seq, &ch, &dig, &blob, &room.admin)).await;
        let st = a.next_skipping(ft::CHECKPOINT_STATUS).await.unwrap_or_else(|| panic!("epoch {epoch}: no status"));
        assert_eq!(st.body, [&id[..], &[2]].concat(), "epoch {epoch}");
        prev_rec = wire::sha256(&[&rec]);
        prev_ck = id;
    }
}

/// BUILD-3's 1,000-op burst (2026-11-29 19:53): one host fires 1,000 ops at once. Every op gets exactly
/// one reply (OP_ACK or ERROR 4 RATE_LIMITED, SPEC 5.16 and 5.17: 60 OP/s, burst 120, the frame over the
/// bucket dropped); nothing is lost silently. The host re-sends each rate-limited op, and a WRITE
/// receiver gets every seq 1..=1000 as OP_FANOUT with no gap, its chain linking throughout.
#[tokio::test]
async fn thousand_op_burst_every_op_answered_and_receiver_converges() {
    const N: u32 = 1000;
    let r = Relay::target().await;
    let room = r.create_room().await;
    let (host, rx_m) = (room.member(3), room.member(3));
    let mut rx = room.connect(&rx_m).await.unwrap();
    let mut h = room.connect(&host).await.unwrap();
    let recv = tokio::spawn(async move {
        let (mut seqs, mut prev) = (vec![], [0u8; 32]);
        while seqs.len() < N as usize {
            let f = match rx.recv_within(Duration::from_secs(20)).await {
                Ok(f) => f,
                Err(e) => return (seqs, Some(format!("{e:?}"))),
            };
            if f.t == ft::OP_FANOUT {
                let e = fanout_entry(&f.body);
                assert_eq!(e.prev_chain_hash, prev, "chain links at seq {}", e.seq);
                prev = e.chain_hash;
                seqs.push(e.seq);
            } else {
                assert!(f.t == ft::CAP_CERTS, "receiver got 0x{:02x} {:?}", f.t, f.err_code());
            }
        }
        (seqs, None)
    });
    let bodies: Vec<Vec<u8>> = (0..N).map(|_| op_body(&room.id, ft::OP_DELTA, 0, &host, &rand(), &[], 120)).collect();
    let mut pending: Vec<u32> = (0..N).collect();
    let (mut acked, mut first_limited, mut round) = (0u32, None, 0);
    while !pending.is_empty() {
        // Round 0 is the burst; later rounds re-send what was rate-limited, one bucket's worth at a time.
        let batch: Vec<u32> = if round == 0 { pending.clone() } else { pending.iter().copied().take(100).collect() };
        for &i in &batch {
            h.send(ft::OP_DELTA, 0, i, &bodies[i as usize]).await;
        }
        let mut limited = vec![];
        let mut replies = 0;
        while replies < batch.len() {
            let f = h.recv_within(Duration::from_secs(10)).await.expect("a reply for every op");
            match f.t {
                ft::OP_ACK => {
                    assert_eq!(&f.body[..16], &bodies[f.req as usize][..16]);
                    acked += 1;
                    replies += 1;
                }
                ft::ERROR => {
                    assert_eq!(f.err_code(), Some(4), "only RATE_LIMITED");
                    limited.push(f.req);
                    replies += 1;
                }
                _ => {}
            }
        }
        if round == 0 {
            first_limited = Some(limited.len());
        }
        let done: std::collections::HashSet<u32> = batch.iter().copied().filter(|i| !limited.contains(i)).collect();
        pending.retain(|i| !done.contains(i));
        round += 1;
        assert!(round < 200, "no progress");
        if !pending.is_empty() {
            tokio::time::sleep(Duration::from_millis(1700)).await;
        }
    }
    assert_eq!(acked, N);
    let limited0 = first_limited.unwrap();
    assert!(limited0 > 0 && limited0 < N as usize, "the burst met the bucket: {limited0} limited");
    let (seqs, err) = tokio::time::timeout(Duration::from_secs(30), recv).await.expect("receiver done").unwrap();
    assert_eq!(err, None, "receiver stopped at {} of {N}", seqs.len());
    assert_eq!(seqs, (1..=N as u64).collect::<Vec<_>>());
    eprintln!("burst: {} acked at once, {limited0} rate-limited and re-sent over {round} rounds; receiver at {N}/{N}", N as usize - limited0);
}

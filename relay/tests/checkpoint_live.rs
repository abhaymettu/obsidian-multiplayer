//! Driver call BUILD-1 Q2 (2026-11-30): on CHECKPOINT_COMMIT the relay sends the 278 B SYNC_CHECKPOINT
//! (status || header || sig) to every other live socket, immediately before CHECKPOINT_STATUS, so live
//! peers learn covers_seq and covers_chain_hash (safety fingerprint, ADR-15 ATTEST) without reconnecting.
mod common;
use common::*;
use obre1_relay::wire::{self, ft};

#[tokio::test]
async fn commit_sends_sync_checkpoint_before_status_to_live_sockets() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let (bob, carol) = (room.member(3), room.member(3));
    let mut b = room.connect(&bob).await.unwrap();
    let mut hs = vec![[0u8; 32]];
    for i in 0..3u32 {
        hs.push(b.put_op(&op_body(&room.id, ft::OP_DELTA, 0, &bob, &rand(), &[], 40), i).await.1);
    }
    let mut c = room.connect(&carol).await.unwrap();
    let mut a = room.connect(&room.admin).await.unwrap();
    let (id, blob, dig) = (rand::<16>(), rand::<32>().repeat(4), rand::<32>());
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&id));
    assert_eq!(http_send(&r.http, &bob, "PUT", &path, r.now_s(), blob.clone()).await.status(), 201);
    let body = ckpt_commit_body(&room.id, 0, &id, &[0; 16], 2, &hs[2], &dig, &blob, &bob);
    b.send(ft::CHECKPOINT_COMMIT, 0, 0, &body).await;
    for (who, s) in [("carol", &mut c), ("admin", &mut a)] {
        // CAP_CERTS for the author may come first (F9: a socket whose live set lacks it).
        let mut f1 = s.recv().await.unwrap_or_else(|| panic!("{who}: nothing"));
        while f1.t == ft::CAP_CERTS {
            f1 = s.recv().await.unwrap_or_else(|| panic!("{who}: nothing"));
        }
        assert_eq!(f1.t, ft::SYNC_CHECKPOINT, "{who}: first frame 0x{:02x}, want SYNC_CHECKPOINT", f1.t);
        assert_eq!(f1.body.len(), 278);
        assert_eq!(f1.body, [&[1u8][..], &body].concat(), "{who}: status || header || sig");
        let h = wire::parse_ckpt_header(&f1.body[1..214]).unwrap();
        assert_eq!((h.covers_seq, h.covers_chain_hash), (2, hs[2]));
        let f2 = s.recv().await.unwrap();
        assert_eq!((f2.t, f2.body.clone()), (ft::CHECKPOINT_STATUS, [&id[..], &[1]].concat()), "{who}: then CHECKPOINT_STATUS");
    }
    // The committer gets only CHECKPOINT_STATUS.
    let f = b.recv().await.unwrap();
    assert_eq!(f.t, ft::CHECKPOINT_STATUS);
    // Carol attests from the live header: VERIFIED, no reconnect.
    c.send(ft::CHECKPOINT_ATTEST, 0, 0, &attest_body(b"obre1-attest-v1", &room.id, &id, &dig, &carol)).await;
    assert_eq!(c.expect(ft::CHECKPOINT_STATUS).await.body, [&id[..], &[2]].concat());
}

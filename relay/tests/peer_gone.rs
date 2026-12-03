//! 0.2.4 relay presence and close codes: PEER_GONE when a cap's last socket leaves (P1-1 step 5), a
//! missing room answered with ERROR 9 and a close (P1-9), the 90 s idle close (P2-6).
mod common;
use common::*;
use std::time::Duration;

const PEER_GONE: u8 = 0x21;

/// Frames of type `t` that arrive within `d` (other frames are skipped).
async fn frames_of(c: &mut Client, t: u8, d: Duration) -> Vec<Frame> {
    let deadline = tokio::time::Instant::now() + d;
    let mut out = vec![];
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        match c.recv_within(left).await {
            Ok(f) if f.t == t => out.push(f),
            Ok(_) => {}
            Err(_) => return out,
        }
    }
}

#[tokio::test]
async fn peer_gone_fans_out_when_the_last_socket_of_a_cap_leaves() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let alice = room.member(3);
    let bob = room.member(1);
    let a1 = room.connect(&alice).await.unwrap();
    let a2 = room.connect(&alice).await.unwrap();
    let mut b = room.connect(&bob).await.unwrap();
    // one of Alice's two sockets goes: she is still here, nobody is told
    drop(a1);
    assert!(frames_of(&mut b, PEER_GONE, Duration::from_millis(500)).await.is_empty(), "PEER_GONE while another socket of the cap is live");
    // her last socket goes: Bob gets one PEER_GONE naming her cap_id
    drop(a2);
    let got = frames_of(&mut b, PEER_GONE, Duration::from_millis(1000)).await;
    assert_eq!(got.len(), 1, "one PEER_GONE");
    assert_eq!(got[0].body, alice.cap_id.to_vec());
    assert_eq!(got[0].req, 0);
}

#[tokio::test]
async fn peer_gone_never_reaches_a_socket_before_auth() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let alice = room.member(3);
    let a = room.connect(&alice).await.unwrap();
    // a socket that has its challenge but has not answered it
    let mut pre = Client::open(&room.ws_url(), room.id).await;
    let ch = pre.recv().await.expect("challenge");
    assert_eq!(ch.t, obre1_relay::wire::ft::AUTH_CHALLENGE);
    drop(a);
    assert!(frames_of(&mut pre, PEER_GONE, Duration::from_millis(500)).await.is_empty());
}

#[tokio::test]
async fn missing_room_gets_error_9_then_close() {
    let r = Relay::inproc().await;
    let mut c = Client::open(&format!("{}/v1/ws?room={}", r.ws, b64u(&rand::<32>())), rand()).await;
    let seen = c.closed_within(Duration::from_secs(3)).await.expect("closed, not held open until the auth timeout");
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].err_code(), Some(9));
}

#[test]
fn idle_close_is_90_s() {
    assert_eq!(obre1_relay::Limits::default().idle_close_ms, 90_000);
}

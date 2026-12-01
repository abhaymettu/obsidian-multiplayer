//! P5 audit findings on the relay (AUDIT.md F1 to F3): per-IP caps bind an IPv6 /64, a relay-wide
//! storage cap refuses uploads and room creates with 507, and a relay backs up at start when its
//! newest backup is a day old or missing.
mod common;
use common::*;
use std::time::Duration;

async fn bad_create(r: &Relay, ip: &str) -> u16 {
    client().post(format!("{}/v1/rooms", r.http)).header("cf-connecting-ip", ip).body(vec![0u8; 3]).send().await.unwrap().status().as_u16()
}

#[tokio::test]
async fn f1_room_create_cap_binds_an_ipv6_slash64() {
    let r = Relay::inproc().await;
    let mut got = vec![];
    for i in 1..=12u32 {
        got.push(bad_create(&r, &format!("2001:db8::{i:x}")).await);
    }
    assert_eq!(got[..10], [400; 10], "first 10 from one /64 reach the body check: {got:?}");
    assert_eq!(got[10..], [429, 429], "11th and 12th address in the same /64 are over the cap: {got:?}");
    // Control: 12 addresses in 12 different /64s each have their own budget.
    for i in 1..=12u32 {
        assert_eq!(bad_create(&r, &format!("2001:db8:0:{i:x}::1")).await, 400, "/64 number {i}");
    }
    // IPv4 stays per address, and an IPv4-mapped IPv6 address counts as its IPv4 address.
    for _ in 0..10 {
        assert_eq!(bad_create(&r, "198.51.100.7").await, 400);
    }
    assert_eq!(bad_create(&r, "::ffff:198.51.100.7").await, 429, "mapped address shares the IPv4 budget");
    assert_eq!(bad_create(&r, "198.51.100.8").await, 400, "neighbour IPv4 has its own budget");
}

#[test]
fn f1_client_ip_keys() {
    let lo: std::net::SocketAddr = "127.0.0.1:9".parse().unwrap();
    let mut h = axum::http::HeaderMap::new();
    let key = |h: &axum::http::HeaderMap, peer: std::net::SocketAddr| obre1_relay::client_ip(peer, h);
    h.insert("cf-connecting-ip", "2001:DB8:0:0:abcd::1".parse().unwrap());
    assert_eq!(key(&h, lo), "2001:db8::/64");
    h.insert("cf-connecting-ip", " 203.0.113.9 ".parse().unwrap());
    assert_eq!(key(&h, lo), "203.0.113.9");
    h.insert("cf-connecting-ip", "not an ip".parse().unwrap());
    assert_eq!(key(&h, lo), "shared", "an unparseable header shares one budget");
    let v6peer: std::net::SocketAddr = "[2001:db8:1:2:3:4:5:6]:9".parse().unwrap();
    assert_eq!(key(&axum::http::HeaderMap::new(), v6peer), "2001:db8:1:2::/64");
}

async fn put_ckpt(r: &Relay, room: &TRoom, m: &Member, n: usize) -> u16 {
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&rand::<16>()));
    http_send(&r.http, m, "PUT", &path, r.now_s(), vec![9u8; n]).await.status().as_u16()
}

#[tokio::test]
async fn f2_relay_wide_storage_cap() {
    let base = Relay::inproc().await;
    let floor = base.sh.as_ref().unwrap().storage_used();
    assert!(floor > 0, "an empty relay measures its database");
    // Room for one 600 KiB checkpoint over what is on disk, not two, in any number of rooms.
    let r = Relay::inproc_with(obre1_relay::Limits { storage_max: floor + 1024 * 1024, ..Default::default() }).await;
    let a = r.create_room().await;
    let b = r.create_room().await;
    assert_eq!(put_ckpt(&r, &a, &a.member(3), 600 * 1024).await, 201);
    assert_eq!(put_ckpt(&r, &b, &b.member(3), 600 * 1024).await, 507, "second room is under its own 2 GiB but the relay is full");
    assert_eq!(put_ckpt(&r, &b, &b.member(3), 1024).await, 201, "a small upload still fits");
    // A relay already past its cap refuses new rooms.
    let full = Relay::inproc_with(obre1_relay::Limits { storage_max: 1, ..Default::default() }).await;
    let rq = client().post(format!("{}/v1/rooms", full.http)).header("cf-connecting-ip", "10.9.9.9").body(vec![0u8; 128]);
    assert_eq!(rq.send().await.unwrap().status().as_u16(), 507);
    // Control: the default has no relay-wide cap.
    assert_eq!(obre1_relay::Limits::default().storage_max, u64::MAX);
}

fn backups(r: &Relay) -> usize {
    std::fs::read_dir(r.data_dir().join("backups")).map(|d| d.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "db")).count()).unwrap_or(0)
}

#[tokio::test]
async fn f3_backup_at_start_when_none_is_recent() {
    let r = Relay::inproc().await;
    let t = std::time::Instant::now();
    while backups(&r) == 0 && t.elapsed() < Duration::from_secs(5) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(backups(&r), 1, "a fresh relay with no backups writes one at start");
    // A restart with a backup under a day old does not take another.
    let r2 = r.reopen().await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(backups(&r), 1, "recent backup: no new one at restart");
    // A backup more than a day old: the restarted relay takes a new one at once.
    let dir = r.data_dir().join("backups");
    for e in std::fs::read_dir(&dir).unwrap().flatten() {
        std::fs::remove_file(e.path()).unwrap();
    }
    let old = r.now_s() - 25 * 3600;
    std::fs::write(dir.join(format!("relay-{old}.db")), b"").unwrap();
    drop(r2);
    let _r3 = r.reopen().await;
    let t = std::time::Instant::now();
    while backups(&r) < 2 && t.elapsed() < Duration::from_secs(5) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(backups(&r), 2, "stale backup: a new one at restart");
}

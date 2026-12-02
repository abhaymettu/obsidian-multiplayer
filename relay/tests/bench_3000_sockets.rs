//! Bounded group-commit benchmark. Ignored by default; run explicitly for RECEIPTS.md numbers.

mod common;

use common::Relay;
use futures_util::future::join_all;
use obre1_relay::wire::ft;
use std::time::Instant;

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "benchmark: run explicitly"]
async fn bench_1000_sockets_full_group_commit() {
    const N: usize = 1000;
    let mut limits = obre1_relay::Limits::default();
    limits.sockets_per_room = N + 16;
    limits.preauth_per_ip_room = N + 16;
    limits.preauth_per_ip = N + 16;
    limits.cap_op_rate = 100_000.0;
    limits.cap_op_burst = 100_000.0;
    limits.sponsor_op_rate = 100_000.0;
    limits.sponsor_op_burst = 100_000.0;
    limits.room_op_rate = 100_000.0;
    limits.room_op_burst = 100_000.0;
    limits.agent_room_rate = 100_000.0;
    limits.agent_room_burst = 100_000.0;
    let relay = Relay::inproc_with(limits).await;
    let room = relay.create_room().await;

    let mut clients = Vec::new();
    for _ in 0..10 {
        let batch = join_all((0..100).map(|_| room.connect(&room.admin))).await;
        clients.extend(batch.into_iter().map(|c| c.unwrap()));
    }
    assert_eq!(clients.len(), N);

    let bodies: Vec<_> = (0..N)
        .map(|_| {
            let op_id: [u8; 16] = common::rand();
            common::op_body(&room.id, ft::OP_DELTA, 0, &room.admin, &op_id, &[], 160)
        })
        .collect();
    let (go, rx) = tokio::sync::watch::channel(false);
    let mut tasks = Vec::new();
    for (i, mut c) in clients.into_iter().enumerate() {
        let body = bodies[i].clone();
        let mut rx = rx.clone();
        tasks.push(tokio::spawn(async move {
            rx.wait_for(|v| *v).await.unwrap();
            let t = Instant::now();
            c.put_op(&body, i as u32 + 1).await;
            t.elapsed().as_secs_f64() * 1000.0
        }));
    }
    let release = Instant::now();
    go.send(true).unwrap();
    let mut lat: Vec<f64> = join_all(tasks)
        .await
        .into_iter()
        .map(|r| r.unwrap())
        .collect();
    let total = release.elapsed().as_secs_f64();
    lat.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let pct = |p: f64| lat[((lat.len() - 1) as f64 * p).round() as usize];
    let ops = N as f64 / total;
    println!("bench_1000_sockets_full_group_commit sockets={N} ack_p50_ms={:.3} ack_p99_ms={:.3} ops_per_s={:.1} total_s={:.3}", pct(0.50), pct(0.99), ops, total);
    assert_eq!(lat.len(), N);
}

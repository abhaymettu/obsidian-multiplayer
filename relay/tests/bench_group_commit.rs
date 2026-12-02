// P0-3 bench: OP_DELTA -> OP_ACK latency and sponsor admission counts with FULL durability.
mod common;
use common::*;
use std::time::Duration;

async fn relay() -> Relay {
    Relay::inproc_with(mutant_limits(obre1_relay::Limits::default())).await
}

fn hour(r: &Relay) -> u64 {
    r.now_s() + 3600
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sponsor_admission_profile() {
    let r = relay().await;
    let room = r.create_room().await;
    let carol = room.member(3);
    let mut js = vec![];
    let t0 = std::time::Instant::now();
    for _ in 0..16 {
        let ag = room.sponsored(&carol, 3, hour(&r));
        let c = room.connect(&ag).await.unwrap();
        js.push(tokio::spawn(pump(c, ag, 30.0, Duration::from_secs(3), 40)));
    }
    let mut acked = 0;
    let mut limited = 0;
    let mut lat = vec![];
    let mut last_ack: Option<std::time::Instant> = None;
    let mut first_ack: Option<std::time::Instant> = None;
    for j in js {
        let (_, p) = j.await.unwrap();
        acked += p.acked;
        limited += p.limited;
        lat.extend(p.lat_ms.iter().copied());
        for (_, at) in &p.acks {
            if first_ack.is_none_or(|f| *at < f) { first_ack = Some(*at); }
            if last_ack.is_none_or(|l| *at > l) { last_ack = Some(*at); }
        }
    }
    let span = match (first_ack, last_ack) { (Some(f), Some(l)) => (l - f).as_secs_f64(), _ => 0.0 };
    eprintln!("BENCH sponsor: acked {acked} limited {limited} span {span:.2}s elapsed {:.2}s p50 {:.1} p99 {:.1} ms",
        t0.elapsed().as_secs_f64(), pct(&lat, 0.5), pct(&lat, 0.99));
}

/// One writer pacing at 30/s with no contention: the cost FULL+group commit adds to a single op.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn solo_ack_latency() {
    let r = relay().await;
    let room = r.create_room().await;
    let m = room.member(3);
    let c = room.connect(&m).await.unwrap();
    let (_, p) = pump(c, m, 30.0, Duration::from_secs(3), 40).await;
    eprintln!("BENCH solo: acked {} p50 {:.1} p99 {:.1} ms over {}", p.acked, pct(&p.lat_ms, 0.5), pct(&p.lat_ms, 0.99), p.lat_ms.len());
}

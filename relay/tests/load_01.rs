//! LOAD-01 (UNIFIED-SPEC 5.6 envelope): 10 people typing 3 op/s with presence at 10 Hz and 5 sponsors x
//! 4 agents at 30 op/s with presence at 2 Hz, 30 sockets (presence rides each one's op socket), in one
//! room on the spawned binary. People are never rate
//! limited and keep p99 <= 25 ms (check_latency); a sponsor's 17th agent socket is ERROR 12; VmHWM <= 384 MiB.
//! LOAD01_SECS sets the run (default 20; 600 for the full envelope). Mutant: noHumanReserve.
mod common;
use common::*;
use std::time::Duration;

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn load_01_envelope() {
    let _serial = timing_lock();
    let secs: u64 = std::env::var("LOAD01_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(20);
    let dur = Duration::from_secs(secs);
    let menv = mutant_env();
    let env: Vec<(&str, &str)> = menv.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let r = Relay::spawn_bin_with(&env).await;
    let pid = r.pid().unwrap();
    let room = r.create_room().await;
    let exp = r.now_s() + secs + 3600;
    let mut people = vec![];
    for _ in 0..10 {
        let m = room.member(3);
        people.push((room.connect(&m).await.unwrap(), m));
    }
    let mut agents = vec![];
    let mut sponsors = vec![];
    for _ in 0..5 {
        let s = room.member(3);
        for _ in 0..4 {
            let ag = room.sponsored(&s, 3, exp);
            agents.push((room.connect(&ag).await.unwrap(), ag));
        }
        sponsors.push(s);
    }
    // Sponsor 0 holds 4 agent sockets; 12 more reach 16, the 17th is refused. The 12 close before the load.
    let mut idle = vec![];
    for _ in 0..12 {
        idle.push(room.connect(&room.sponsored(&sponsors[0], 3, exp)).await.unwrap());
    }
    assert_eq!(room.connect(&room.sponsored(&sponsors[0], 3, exp)).await.err(), Some(Some(12)), "17th agent socket of one sponsor");
    drop(idle);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let ajs: Vec<_> = agents.into_iter().map(|(c, m)| tokio::spawn(pump_p(c, m, 30.0, dur, 200, 2.0))).collect();
    // Each person is a separate device: its own thread, so one client's decoding of the room's fan-out
    // does not delay another's timing.
    let pjs: Vec<_> = people.into_iter().map(|(c, m)| on_own_thread(pump_p(c, m, 3.0, dur, 60, 10.0))).collect();
    let mut peak = 0;
    let start = std::time::Instant::now();
    while start.elapsed() < dur {
        peak = peak.max(vm_hwm_kib(pid));
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let (mut lat, mut limited, mut other, mut packed) = (vec![], 0, vec![], 0);
    for p in pjs.into_iter().map(|j| j.join().unwrap().1) {
        lat.extend(p.lat_ms);
        limited += p.limited;
        other.extend(p.other);
        packed += p.acked;
    }
    let mut aacked = 0;
    for j in ajs {
        aacked += j.await.unwrap().1.acked;
    }
    peak = peak.max(vm_hwm_kib(pid));
    let (p50, p99) = (pct(&lat, 0.5), pct(&lat, 0.99));
    eprintln!("LOAD-01 {secs} s: people acked {packed} limited {limited} p50 {p50:.1} p99 {p99:.1} ms; agents acked {aacked} ({:.0}/s); VmHWM {} MiB", aacked as f64 / secs as f64, peak / 1024);
    assert_eq!(limited, 0, "people rate limited");
    assert!(other.is_empty(), "people errors {other:?}");
    check_latency("LOAD-01 people", &lat);
    assert!(peak <= 384 * 1024, "VmHWM {} MiB", peak / 1024);
}

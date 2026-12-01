//! obre1-relay --listen 127.0.0.1:8787 --data <dir> --public-origin https://mp-share.abhaymettu.com

use obre1_relay::{serve, tune_allocator, Config, Limits, Shared};
use std::path::PathBuf;

fn usage() -> ! {
    eprintln!("usage: obre1-relay --listen ADDR --data DIR [--public-origin URL] [--storage-max BYTES]");
    std::process::exit(2)
}

/// "8589934592", "8G", "512M", "64K" (binary units).
fn parse_bytes(v: &str) -> Option<u64> {
    let v = v.trim();
    let (n, mul) = match v.chars().last()?.to_ascii_uppercase() {
        'K' => (&v[..v.len() - 1], 1u64 << 10),
        'M' => (&v[..v.len() - 1], 1 << 20),
        'G' => (&v[..v.len() - 1], 1 << 30),
        'T' => (&v[..v.len() - 1], 1 << 40),
        _ => (v, 1),
    };
    n.trim().parse::<u64>().ok()?.checked_mul(mul)
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    tune_allocator();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_env("OBRE1_LOG").unwrap_or_else(|_| "info".into()))
        .with_target(false)
        .init();
    let mut listen = None;
    let mut data = None;
    let mut origin = None;
    let mut storage_max = None;
    let mut a = std::env::args().skip(1);
    while let Some(k) = a.next() {
        match k.as_str() {
            "--listen" => listen = a.next(),
            "--data" => data = a.next().map(PathBuf::from),
            "--public-origin" => origin = a.next(),
            "--storage-max" => storage_max = Some(a.next().and_then(|v| parse_bytes(&v)).unwrap_or_else(|| usage())),
            "--version" => {
                println!("obre1-relay {}", obre1_relay::VERSION);
                return Ok(());
            }
            _ => usage(),
        }
    }
    let (Some(listen), Some(data)) = (listen, data) else { usage() };
    let mut limits = Limits::default();
    if let Some(n) = storage_max {
        limits.storage_max = n;
    }
    // Test knob (not part of the SPEC 10 CLI): a shorter idle-room eviction window.
    if let Some(ms) = std::env::var("OBRE1_ROOM_IDLE_MS").ok().and_then(|v| v.parse().ok()) {
        limits.room_idle_ms = ms;
    }
    // AKILL 6.2 mutant runs only: a binary built without `--features mutants` ignores this.
    #[cfg(feature = "mutants")]
    if let Ok(m) = std::env::var("OBRE1_MUTANTS") {
        limits.mutants = m.split(',').map(|s| s.to_string()).collect();
    }
    let sh = Shared::new(Config { data, public_origin: origin, limits })?;
    let l = tokio::net::TcpListener::bind(&listen).await?;
    tracing::info!("listening on {}", l.local_addr()?);
    serve(sh, l).await
}

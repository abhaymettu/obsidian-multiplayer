//! obre1-relay: OBRE-1 v1 blind relay. Sequences, verifies signatures and roles, never decrypts.

pub mod http;
pub mod room;
pub mod sig;
pub mod store;
pub mod wire;
pub mod ws;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

/// AINV-06 reader pool size.
pub const READERS: usize = 8;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Wall clock with an adjustable offset, so tests can step past the 24 h prune grace.
#[derive(Default)]
pub struct Clock {
    offset: AtomicI64,
}
impl Clock {
    pub fn now_ms(&self) -> u64 {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        (t + self.offset.load(Ordering::Relaxed)) as u64
    }
    pub fn advance_ms(&self, ms: i64) {
        self.offset.fetch_add(ms, Ordering::Relaxed);
    }
}

/// SPEC 5.17 defaults.
#[derive(Clone)]
pub struct Limits {
    pub preauth_frame_max: usize,
    pub auth_timeout_ms: u64,
    pub idle_close_ms: u64,
    pub op_rate: f64,
    pub op_burst: f64,
    pub eph_rate: f64,
    pub eph_burst: f64,
    pub preauth_per_ip_room: usize,
    pub sockets_per_room: usize,
    pub checkpoint_max: u64,
    pub blob_max: u64,
    pub room_storage_max: u64,
    /// Bytes on disk over the whole relay (backups not counted); past it uploads and appends are refused
    /// and POST /v1/rooms is 507. u64::MAX (the default) is no relay-wide cap; set with --storage-max.
    pub storage_max: u64,
    pub stamp_device_tags: usize,
    pub stamp_file_tags: usize,
    pub ephemeral_backpressure: usize,
    /// Bytes one socket may have queued (frame length + 64 per frame) before it is closed.
    pub outbound_max: usize,
    /// Bytes queued over all sockets past which a socket holding more than 1 MiB of it is closed.
    pub outbound_global_max: usize,
    /// Past outbound_global_max, sockets holding more than this many queued bytes are closed.
    pub outbound_global_floor: usize,
    /// A room actor with no socket and no command for this long is evicted (reloaded on next use).
    pub room_idle_ms: u64,
    /// AINV-06 tiers (applied in the room actor after dedupe): per cap, per sponsor (agents), per room.
    pub cap_op_rate: f64,
    pub cap_op_burst: f64,
    pub sponsor_op_rate: f64,
    pub sponsor_op_burst: f64,
    /// Op body bytes per second one agent cap may sequence (burst twice that).
    pub agent_bytes_rate: f64,
    pub room_op_rate: f64,
    pub room_op_burst: f64,
    /// Agents' share of the room bucket (5.5 L6: 300/s per room, 30/s of it reserved for people).
    pub agent_room_rate: f64,
    pub agent_room_burst: f64,
    /// Live agent sockets one sponsor may hold in a room (E-A2), past it ERROR 12.
    pub agent_sockets_per_sponsor: usize,
    /// SYNC_REQ per socket.
    pub sync_req_rate: f64,
    pub sync_req_burst: f64,
    /// Pre-auth sockets per client IP over all rooms.
    pub preauth_per_ip: usize,
    /// POST /v1/rooms per client IP per minute (429 past it).
    pub room_create_per_min: usize,
    /// Room actors resident at once; past it, the idlest socketless one is evicted.
    pub max_resident_rooms: usize,
    /// Entries in the HTTP replay window and in the presigned-PUT map.
    pub replay_max: usize,
    pub presign_max: usize,
    /// Named mutants (AKILL 6.2), only for the test suite: each turns one guard off.
    pub mutants: Vec<String>,
}
impl Limits {
    pub fn mutant(&self, name: &str) -> bool {
        !self.mutants.is_empty() && self.mutants.iter().any(|m| m == name)
    }
}
impl Default for Limits {
    fn default() -> Self {
        Limits {
            preauth_frame_max: 4096,
            auth_timeout_ms: 10_000,
            idle_close_ms: 90_000,
            op_rate: 60.0,
            op_burst: 120.0,
            eph_rate: 30.0,
            eph_burst: 60.0,
            preauth_per_ip_room: 20,
            sockets_per_room: 256,
            checkpoint_max: 64 * 1024 * 1024,
            blob_max: 200 * 1024 * 1024,
            room_storage_max: 2 * 1024 * 1024 * 1024,
            storage_max: u64::MAX,
            stamp_device_tags: 64,
            stamp_file_tags: 20_000,
            ephemeral_backpressure: 1024 * 1024,
            outbound_max: 8 * 1024 * 1024,
            outbound_global_max: 192 * 1024 * 1024,
            outbound_global_floor: 1024 * 1024,
            room_idle_ms: 300_000,
            cap_op_rate: 120.0,
            cap_op_burst: 240.0,
            sponsor_op_rate: 120.0,
            sponsor_op_burst: 240.0,
            agent_bytes_rate: 2.0 * 1024.0 * 1024.0,
            room_op_rate: 300.0,
            room_op_burst: 600.0,
            agent_room_rate: 270.0,
            agent_room_burst: 540.0,
            agent_sockets_per_sponsor: 16,
            sync_req_rate: 2.0,
            sync_req_burst: 4.0,
            preauth_per_ip: 64,
            room_create_per_min: 10,
            max_resident_rooms: 1024,
            replay_max: 100_000,
            presign_max: 100_000,
            mutants: Vec::new(),
        }
    }
}

pub struct Config {
    pub data: PathBuf,
    pub public_origin: Option<String>,
    pub limits: Limits,
}

pub struct Shared {
    pub data: PathBuf,
    pub public_origin: Option<String>,
    pub limits: Limits,
    pub clock: Clock,
    pub secret: [u8; 32],
    rooms: Mutex<HashMap<[u8; 32], RoomEntry>>,
    room_gen: std::sync::atomic::AtomicU64,
    /// Room evictions so far (the trim task returns freed memory to the OS after a batch).
    pub evictions: std::sync::atomic::AtomicU64,
    /// Bytes of frames held in socket queues, each frame once however many queues hold it (room::Frame).
    pub outbound: Arc<std::sync::atomic::AtomicUsize>,
    /// Pre-auth sockets per (room, client ip): RAM only (5.17 E5).
    pub preauth: Mutex<HashMap<([u8; 32], String), usize>>,
    /// HTTP replay window: (cap_id, ts, sig) -> expiry ms.
    pub replay: Mutex<HashMap<Vec<u8>, u64>>,
    /// Presigned blob PUTs: (room, blob) -> size, expiry, bound cap_ids (AINV-09).
    pub presigned: Mutex<HashMap<([u8; 32], [u8; 16]), Presigned>>,
    /// Pre-auth sockets per client IP over all rooms (AINV-06).
    pub preauth_ip: Mutex<HashMap<String, usize>>,
    /// POST /v1/rooms times (ms) per client IP in the last minute.
    pub room_creates: Mutex<HashMap<String, std::collections::VecDeque<u64>>>,
    /// The one writer connection (AINV-06): every room actor and HTTP write goes through it.
    pub db: Mutex<rusqlite::Connection>,
    /// Reader pool (store::open_reader) for join syncs: idle connections and how many exist, at most
    /// READERS (AINV-06 8-reader pool); a reader past that waits for one to come back.
    pub readers: Mutex<(Vec<rusqlite::Connection>, usize)>,
    readers_cv: std::sync::Condvar,
    /// Joins (chain and proof checks, then the sync read) run at most this many at once (a quarter of the cores, at least one), so a flood
    /// of joins cannot take the CPU from sequencing and fan-out. Joins wait; none is refused.
    pub sync_slots: tokio::sync::Semaphore,
    pub next_sock: std::sync::atomic::AtomicU64,
    /// Authenticated socket tasks still running (ws::run, from AUTH_OK until the task ends).
    pub live_sockets: Arc<std::sync::atomic::AtomicUsize>,
    /// Bytes on disk at the last measure (data dir without backups) and bytes taken since (relay-wide cap).
    disk_used: std::sync::atomic::AtomicU64,
    charged: std::sync::atomic::AtomicU64,
}

impl Shared {
    pub fn new(cfg: Config) -> std::io::Result<Arc<Shared>> {
        std::fs::create_dir_all(&cfg.data)?;
        set_mode(&cfg.data, 0o700);
        let secret = load_secret(&cfg.data.join("relay.secret"))?;
        let db = store::open(&cfg.data.join("relay.db")).map_err(std::io::Error::other)?;
        // One bound on SQLite's own heap for the whole process (page caches give way past it).
        let _ = db.pragma_update(None, "soft_heap_limit", 64i64 * 1024 * 1024);
        let sh = Arc::new(Shared {
            data: cfg.data,
            public_origin: cfg.public_origin,
            limits: cfg.limits,
            clock: Clock::default(),
            secret,
            rooms: Mutex::new(HashMap::new()),
            room_gen: 1.into(),
            evictions: 0.into(),
            outbound: Arc::new(0.into()),
            preauth: Mutex::new(HashMap::new()),
            replay: Mutex::new(HashMap::new()),
            presigned: Mutex::new(HashMap::new()),
            preauth_ip: Mutex::new(HashMap::new()),
            room_creates: Mutex::new(HashMap::new()),
            db: Mutex::new(db),
            readers: Mutex::new((Vec::new(), 0)),
            readers_cv: std::sync::Condvar::new(),
            sync_slots: tokio::sync::Semaphore::new((std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4) / 4).max(1)),
            next_sock: 1.into(),
            live_sockets: Arc::new(0.into()),
            disk_used: 0.into(),
            charged: 0.into(),
        });
        sh.measure_storage();
        Ok(sh)
    }

    /// Re-read the bytes on disk (the data dir without backups/) and drop what was taken since the last
    /// measure, which is now on disk or was never written.
    pub fn measure_storage(&self) {
        fn walk(p: &Path, skip: &Path) -> u64 {
            let Ok(d) = std::fs::read_dir(p) else { return 0 };
            d.flatten()
                .map(|e| {
                    let q = e.path();
                    match e.file_type() {
                        Ok(t) if t.is_dir() && q != skip => walk(&q, skip),
                        Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
                        _ => 0,
                    }
                })
                .sum()
        }
        let n = walk(&self.data, &self.data.join("backups"));
        self.disk_used.store(n, Ordering::Relaxed);
        self.charged.store(0, Ordering::Relaxed);
    }
    /// Bytes the relay holds now as far as the cap is concerned (last measure plus taken since).
    pub fn storage_used(&self) -> u64 {
        self.disk_used.load(Ordering::Relaxed).saturating_add(self.charged.load(Ordering::Relaxed))
    }
    /// Take `bytes` under the relay-wide cap (F2); false past it.
    pub fn storage_take(&self, bytes: u64) -> bool {
        if self.limits.storage_max == u64::MAX {
            return true;
        }
        let disk = self.disk_used.load(Ordering::Relaxed);
        let mut c = self.charged.load(Ordering::Relaxed);
        loop {
            if disk.saturating_add(c).saturating_add(bytes) > self.limits.storage_max {
                return false;
            }
            match self.charged.compare_exchange_weak(c, c + bytes, Ordering::Relaxed, Ordering::Relaxed) {
                Ok(_) => return true,
                Err(now) => c = now,
            }
        }
    }
    /// Give back bytes taken and never written.
    pub fn storage_give(&self, bytes: u64) {
        let mut c = self.charged.load(Ordering::Relaxed);
        while let Err(now) = self.charged.compare_exchange_weak(c, c.saturating_sub(bytes), Ordering::Relaxed, Ordering::Relaxed) {
            c = now;
        }
    }
    /// Seconds (relay clock) of the newest data/backups/relay-<ts>.db, if any.
    pub fn newest_backup_s(&self) -> Option<u64> {
        std::fs::read_dir(self.data.join("backups"))
            .ok()?
            .flatten()
            .filter_map(|e| e.file_name().to_str()?.strip_prefix("relay-")?.strip_suffix(".db")?.parse::<u64>().ok())
            .max()
    }

    /// Room actors currently running.
    pub fn open_rooms(&self) -> usize {
        self.rooms.lock().unwrap().values().filter(|e| !e.tx.is_closed()).count()
    }

    /// Called by a room actor that has been idle: under the registry lock, if no RoomRef pins it and
    /// its queue is empty, its entry goes and its queue closes (true). Anyone who wants the room
    /// after that loads a new actor from SQLite.
    pub(crate) fn try_evict(&self, room_id: &[u8; 32], gen: u64, rx: &mut mpsc::UnboundedReceiver<room::Cmd>) -> bool {
        let mut m = self.rooms.lock().unwrap();
        match m.get(room_id) {
            Some(e) if e.gen == gen && e.pins == 0 && rx.is_empty() && !self.limits.mutant("perRoomSqliteNoEvict") => {}
            _ => return false,
        }
        m.remove(room_id);
        rx.close();
        self.evictions.fetch_add(1, Ordering::Relaxed);
        true
    }

    /// Run `f` on a pooled read-only connection (blocking; call from spawn_blocking).
    pub fn with_reader<T>(&self, f: impl FnOnce(&rusqlite::Connection) -> T) -> Option<T> {
        let c = {
            let mut p = self.readers.lock().unwrap();
            loop {
                if let Some(c) = p.0.pop() {
                    break c;
                }
                if p.1 < READERS {
                    p.1 += 1;
                    drop(p);
                    match store::open_reader(&self.data.join("relay.db")) {
                        Ok(c) => break c,
                        Err(_) => {
                            self.readers.lock().unwrap().1 -= 1;
                            self.readers_cv.notify_one();
                            return None;
                        }
                    }
                }
                p = self.readers_cv.wait(p).unwrap();
            }
        };
        let r = f(&c);
        self.readers.lock().unwrap().0.push(c);
        self.readers_cv.notify_one();
        Some(r)
    }

    /// A pinned handle on the room's actor (loaded from SQLite if it is not running); None if the
    /// room does not exist. While any RoomRef lives, the actor is not evicted.
    pub fn room(self: &Arc<Self>, room_id: &[u8; 32]) -> Option<RoomRef> {
        let mut m = self.rooms.lock().unwrap();
        if let Some(e) = m.get_mut(room_id) {
            if !e.tx.is_closed() {
                e.pins += 1;
                return Some(RoomRef { sh: self.clone(), id: *room_id, gen: e.gen, tx: e.tx.clone() });
            }
        }
        self.pressure_evict(&m);
        // Hard cap: past max_resident_rooms a new room waits (the caller sees it as not found and
        // retries) until an unpinned room has left.
        m.retain(|_, e| !e.tx.is_closed());
        if m.len() >= self.limits.max_resident_rooms {
            return None;
        }
        let gen = self.room_gen.fetch_add(1, Ordering::Relaxed);
        let r = room::Room::load(self.clone(), *room_id, gen).ok().flatten()?;
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(r.run(rx));
        m.insert(*room_id, RoomEntry { tx: tx.clone(), pins: 1, gen });
        Some(RoomRef { sh: self.clone(), id: *room_id, gen, tx })
    }

    pub fn room_dir(&self, kind: &str, room_id: &[u8]) -> PathBuf {
        self.data.join(kind).join(hex::encode(room_id))
    }
    pub fn ckpt_dir(&self, room_id: &[u8]) -> PathBuf {
        self.room_dir("ckpt", room_id)
    }
    pub fn ckpt_path(&self, room_id: &[u8], id: &[u8]) -> PathBuf {
        self.ckpt_dir(room_id).join(hex::encode(id))
    }
    pub fn blob_path(&self, room_id: &[u8], id: &[u8]) -> PathBuf {
        self.room_dir("blobs", room_id).join(hex::encode(id))
    }
    /// (length, SHA-256) of a stored file, streamed.
    pub fn blob_digest(&self, p: &Path) -> Option<(u64, [u8; 32])> {
        use sha2::{Digest, Sha256};
        use std::io::Read;
        let mut f = std::fs::File::open(p).ok()?;
        let mut h = Sha256::new();
        let mut buf = vec![0u8; 1 << 16];
        let mut n = 0u64;
        loop {
            let k = f.read(&mut buf).ok()?;
            if k == 0 {
                break;
            }
            h.update(&buf[..k]);
            n += k as u64;
        }
        Some((n, h.finalize().into()))
    }

    /// Nightly online backup into data/backups (keep 7).
    pub fn backup_now(&self) -> rusqlite::Result<PathBuf> {
        let dir = self.data.join("backups");
        let _ = std::fs::create_dir_all(&dir);
        set_mode(&dir, 0o700);
        let ts = self.clock.now_ms() / 1000;
        let path = dir.join(format!("relay-{ts}.db"));
        {
            // A reader snapshot (WAL), so the backup never holds the writer the room actors share.
            let src = store::open_reader(&self.data.join("relay.db"))?;
            let mut dst = rusqlite::Connection::open(&path)?;
            let b = rusqlite::backup::Backup::new(&src, &mut dst)?;
            b.run_to_completion(256, std::time::Duration::from_millis(5), None)?;
        }
        set_mode(&path, 0o600);
        let mut all: Vec<_> = std::fs::read_dir(&dir).map(|d| d.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "db")).collect()).unwrap_or_default();
        all.sort();
        while all.len() > 7 {
            let _ = std::fs::remove_file(all.remove(0));
        }
        Ok(path)
    }
}

pub struct Presigned {
    pub size: u64,
    /// Expiry, seconds.
    pub exp: u64,
    pub caps: Vec<[u8; 16]>,
}

impl Shared {
    /// AINV-09 purge: expired presigned PUTs and replay entries go; with `revoked`, every presigned PUT
    /// of `room` bound to a revoked cap_id goes too.
    pub fn purge(&self, room: Option<(&[u8; 32], &std::collections::HashSet<[u8; 16]>)>) {
        let now_ms = self.clock.now_ms();
        let now_s = now_ms / 1000;
        self.presigned.lock().unwrap().retain(|(r, _), p| now_s <= p.exp && room.is_none_or(|(rid, rv)| r != rid || !p.caps.iter().any(|c| rv.contains(c))));
        if room.is_none() {
            self.replay.lock().unwrap().retain(|_, exp| *exp > now_ms);
        }
    }

    /// AINV-06: past max_resident_rooms, ask every unpinned room actor to evict itself now (one with
    /// a socket or a queued command stays).
    fn pressure_evict(&self, m: &HashMap<[u8; 32], RoomEntry>) {
        if m.len() < self.limits.max_resident_rooms {
            return;
        }
        for e in m.values().filter(|e| e.pins == 0) {
            let _ = e.tx.send(room::Cmd::Evict);
        }
    }
}

struct RoomEntry {
    tx: mpsc::UnboundedSender<room::Cmd>,
    /// Live RoomRefs (socket tasks, HTTP requests). Changed only under the registry lock.
    pins: usize,
    gen: u64,
}

/// A pinned sender to one room actor; dropping it unpins (see Shared::room).
pub struct RoomRef {
    sh: Arc<Shared>,
    id: [u8; 32],
    gen: u64,
    tx: mpsc::UnboundedSender<room::Cmd>,
}
impl RoomRef {
    pub fn send(&self, c: room::Cmd) -> Result<(), ()> {
        self.tx.send(c).map_err(|_| ())
    }
}
impl Drop for RoomRef {
    fn drop(&mut self) {
        let mut m = self.sh.rooms.lock().unwrap();
        if let Some(e) = m.get_mut(&self.id) {
            if e.gen == self.gen {
                e.pins -= 1;
            }
        }
    }
}

pub fn set_mode(p: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode));
}

fn load_secret(p: &Path) -> std::io::Result<[u8; 32]> {
    if let Ok(b) = std::fs::read(p) {
        if b.len() == 32 {
            return Ok(b.try_into().unwrap());
        }
    }
    let mut s = [0u8; 32];
    getrandom::getrandom(&mut s).map_err(|e| std::io::Error::other(e.to_string()))?;
    std::fs::write(p, s)?;
    set_mode(p, 0o600);
    Ok(s)
}

/// glibc malloc for a long-lived server under a memory cap: a fixed mmap threshold (256 KiB), so a
/// freed frame or sync chunk goes back to the OS at once instead of raising the threshold and staying
/// in an arena, and at most 4 arenas. Call once at start.
pub fn tune_allocator() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, 256 * 1024);
        libc::mallopt(libc::M_ARENA_MAX, 4);
    }
}

fn trim_heap() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::malloc_trim(0);
    }
}

/// The client key for per-IP caps: CF-Connecting-IP when the TCP peer is loopback, else the peer (E5).
/// IPv4 is per address; IPv6 is per /64, the block one subscriber holds (AUDIT F1), and an IPv4-mapped
/// address counts as its IPv4 address. A missing or unparseable header shares one budget.
pub fn client_ip(peer: SocketAddr, headers: &axum::http::HeaderMap) -> String {
    let ip = if peer.ip().is_loopback() {
        match headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<std::net::IpAddr>().ok()) {
            Some(ip) => ip,
            None => return "shared".to_string(),
        }
    } else {
        peer.ip()
    };
    match ip {
        std::net::IpAddr::V4(v4) => v4.to_string(),
        std::net::IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => v4.to_string(),
            None => {
                let s = v6.segments();
                format!("{}/64", std::net::Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0))
            }
        },
    }
}

pub fn app(sh: Arc<Shared>) -> axum::Router {
    http::router(sh)
}

/// Serve on a bound listener until the process ends; also runs the daily backup.
pub async fn serve(sh: Arc<Shared>, listener: tokio::net::TcpListener) -> std::io::Result<()> {
    // Daily backup by the age of the newest one (AUDIT F3): at start when it is a day old or missing, so a
    // relay restarted more often than daily still backs up. Wakes at least hourly to follow the wall clock.
    let b = sh.clone();
    tokio::spawn(async move {
        const DAY: u64 = 24 * 3600;
        loop {
            let now = b.clock.now_ms() / 1000;
            let due = b.newest_backup_s().map_or(0, |t| t.saturating_add(DAY));
            if now < due {
                tokio::time::sleep(std::time::Duration::from_secs((due - now).min(3600))).await;
                continue;
            }
            let b2 = b.clone();
            match tokio::task::spawn_blocking(move || b2.backup_now()).await {
                Ok(Ok(_)) => tracing::info!("backup written"),
                _ => {
                    tracing::error!("backup failed");
                    tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                }
            }
        }
    });
    // After room evictions, hand freed heap back to the OS (glibc keeps it otherwise).
    let t = sh.clone();
    tokio::spawn(async move {
        let mut seen = 0;
        let mut ticks = 0u64;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            t.purge(None);
            ticks += 1;
            if t.limits.storage_max != u64::MAX && ticks % 5 == 0 {
                let t2 = t.clone();
                let _ = tokio::task::spawn_blocking(move || t2.measure_storage()).await;
            }
            let n = t.evictions.load(Ordering::Relaxed);
            if n != seen {
                seen = n;
                let _ = tokio::task::spawn_blocking(trim_heap).await;
            }
        }
    });
    use axum::serve::ListenerExt;
    let listener = listener.tap_io(|t| {
        let _ = t.set_nodelay(true);
    });
    axum::serve(listener, app(sh).into_make_service_with_connect_info::<SocketAddr>()).await
}

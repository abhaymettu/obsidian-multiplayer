//! Shared test client for the relay suites. `Relay::target()` honours OBRE1_RELAY_URL (SPEC 11), so the
//! conformance suite drives the local binary, the hearth deploy or any other OBRE-1 relay with the same code.
#![allow(dead_code)]

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use futures_util::{SinkExt, StreamExt};
use obre1_relay::wire::{self, ft};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

pub type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub fn sha(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}
pub fn b64u(b: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}
pub fn rand<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::getrandom(&mut b).unwrap();
    b
}
pub fn key_from(seed: &[u8; 32]) -> SigningKey {
    SigningKey::from_bytes(seed)
}

// ---------------------------------------------------------------- relay under test

pub struct Relay {
    pub http: String,
    pub ws: String,
    pub sh: Option<Arc<obre1_relay::Shared>>,
    pub external: bool,
    child: Option<tokio::process::Child>,
    _dir: Option<tempfile::TempDir>,
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

/// OBRE1_RELAY_HOST: a Host header for every request (a local front such as Caddy that routes by host).
pub fn host_override() -> Option<String> {
    std::env::var("OBRE1_RELAY_HOST").ok().filter(|h| !h.is_empty())
}
pub fn client() -> reqwest::Client {
    let mut h = reqwest::header::HeaderMap::new();
    if let Some(v) = host_override() {
        h.insert(reqwest::header::HOST, v.parse().unwrap());
    }
    reqwest::Client::builder().default_headers(h).build().unwrap()
}

async fn wait_health(http: &str) {
    for _ in 0..200 {
        if let Ok(r) = client().get(format!("{http}/v1/health")).send().await {
            if r.status().is_success() {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("relay at {http} never became healthy");
}

pub fn install_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

impl Relay {
    /// OBRE1_RELAY_URL (ws:// or wss://) if set, else the release-under-test binary on a free port.
    pub async fn target() -> Relay {
        install_crypto();
        if let Ok(u) = std::env::var("OBRE1_RELAY_URL") {
            let u = u.trim_end_matches('/').to_string();
            let http = u.replacen("wss://", "https://", 1).replacen("ws://", "http://", 1);
            wait_health(&http).await;
            return Relay { ws: http.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1), http, sh: None, external: true, child: None, _dir: None };
        }
        Relay::spawn_bin().await
    }

    pub async fn spawn_bin() -> Relay {
        let dir = tempfile::tempdir().unwrap();
        let mut r = Relay::spawn_bin_at(&dir.path().join("data")).await;
        r._dir = Some(dir);
        r
    }

    pub fn data_dir(&self) -> std::path::PathBuf {
        self._dir.as_ref().expect("local relay").path().join("data")
    }
    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().and_then(|c| c.id())
    }

    /// The binary on a free port over an existing data dir (restart and restore tests).
    pub async fn spawn_bin_at(data: &std::path::Path) -> Relay {
        Relay::spawn_bin_env(data, &[]).await
    }

    /// A fresh spawned binary with extra environment (test knobs such as OBRE1_ROOM_IDLE_MS).
    pub async fn spawn_bin_with(env: &[(&str, &str)]) -> Relay {
        let dir = tempfile::tempdir().unwrap();
        let mut r = Relay::spawn_bin_env(&dir.path().join("data"), env).await;
        r._dir = Some(dir);
        r
    }

    pub async fn spawn_bin_env(data: &std::path::Path, env: &[(&str, &str)]) -> Relay {
        let port = free_port();
        let bin = std::env::var("OBRE1_RELAY_BIN").unwrap_or_else(|_| env!("CARGO_BIN_EXE_obre1-relay").to_string());
        // OBRE1_RELAY_MEMMAX (e.g. 512M): the relay alone runs in its own cgroup scope under that memory cap
        // (systemd-run --scope execs the binary, so the pid and its VmHWM stay the relay's).
        let mut cmd = match std::env::var("OBRE1_RELAY_MEMMAX") {
            Ok(m) => {
                let mut c = tokio::process::Command::new("systemd-run");
                c.args(["--user", "--scope", "--quiet", "-p", &format!("MemoryMax={m}"), "-p", "MemorySwapMax=0", "--"]).arg(&bin);
                c
            }
            Err(_) => tokio::process::Command::new(&bin),
        };
        let child = cmd
            .args(["--listen", &format!("127.0.0.1:{port}"), "--data"])
            .arg(data)
            .envs(env.iter().copied())
            .env("OBRE1_LOG", "warn")
            .kill_on_drop(true)
            .spawn()
            .expect("spawn obre1-relay");
        let http = format!("http://127.0.0.1:{port}");
        wait_health(&http).await;
        Relay { ws: format!("ws://127.0.0.1:{port}"), http, sh: None, external: false, child: Some(child), _dir: None }
    }

    /// In-process relay with a controllable clock (prune timing, expiry) and custom limits.
    pub async fn inproc_with(limits: obre1_relay::Limits) -> Relay {
        install_crypto();
        let dir = tempfile::tempdir().unwrap();
        let sh = obre1_relay::Shared::new(obre1_relay::Config { data: dir.path().join("data"), public_origin: None, limits }).unwrap();
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(obre1_relay::serve(sh.clone(), l));
        let http = format!("http://127.0.0.1:{port}");
        wait_health(&http).await;
        Relay { ws: format!("ws://127.0.0.1:{port}"), http, sh: Some(sh), external: false, child: None, _dir: Some(dir) }
    }
    /// A second in-process relay on this relay's data directory (a restart: rooms load from disk).
    pub async fn reopen(&self) -> Relay {
        let sh = obre1_relay::Shared::new(obre1_relay::Config { data: self.data_dir(), public_origin: None, limits: obre1_relay::Limits::default() }).unwrap();
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(obre1_relay::serve(sh.clone(), l));
        let http = format!("http://127.0.0.1:{port}");
        wait_health(&http).await;
        Relay { ws: format!("ws://127.0.0.1:{port}"), http, sh: Some(sh), external: false, child: None, _dir: None }
    }
    pub async fn inproc() -> Relay {
        Relay::inproc_with(obre1_relay::Limits::default()).await
    }

    pub fn now_s(&self) -> u64 {
        match &self.sh {
            Some(sh) => sh.clock.now_ms() / 1000,
            None => std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs(),
        }
    }
    pub fn advance_ms(&self, ms: i64) {
        self.sh.as_ref().expect("in-process relay").clock.advance_ms(ms);
    }
    /// Run the room's maintenance pass now (prune, upload GC).
    pub async fn tick(&self, room: &[u8; 32]) {
        let sh = self.sh.as_ref().expect("in-process relay");
        sh.room(room).unwrap().send(obre1_relay::room::Cmd::Tick).ok().unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    pub async fn kill(&mut self) {
        if let Some(c) = self.child.as_mut() {
            let _ = c.start_kill();
            let _ = c.wait().await;
        }
    }

    pub async fn create_room(&self) -> TRoom {
        let id: [u8; 32] = rand();
        let admin_sk = key_from(&rand());
        let apub = admin_sk.verifying_key().to_bytes();
        let sig = admin_sk.sign(&[&b"obre1-room-create-v1"[..], &id, &apub].concat()).to_bytes();
        let body = [&id[..], &apub, &sig].concat();
        // A local relay: each room from its own client address (POST /v1/rooms is 10 per minute per IP).
        let mut rq = client().post(format!("{}/v1/rooms", self.http));
        if !self.external {
            let ip: [u8; 3] = rand();
            rq = rq.header("cf-connecting-ip", format!("10.{}.{}.{}", ip[0], ip[1], ip[2]));
        }
        let mut r = rq.try_clone().unwrap().body(body.clone()).send().await.unwrap();
        // A live relay sees every test from one address: past 10 rooms a minute (AINV-06) wait for the window.
        let t = std::time::Instant::now();
        while self.external && r.status().as_u16() == 429 && t.elapsed() < Duration::from_secs(90) {
            tokio::time::sleep(Duration::from_secs(5)).await;
            r = rq.try_clone().unwrap().body(body.clone()).send().await.unwrap();
        }
        assert_eq!(r.status().as_u16(), 201, "POST /v1/rooms");
        let admin_cap: [u8; 16] = rand();
        let cert = make_cert(&id, &admin_cap, &apub, &rand(), 4, 0, 0, 0, &admin_sk);
        let admin = Member { sk: admin_sk, cap_id: admin_cap, role: 4, chain: [&[1u8][..], &cert].concat() };
        TRoom { id, admin, ws: self.ws.clone(), http: self.http.clone() }
    }
}

// ---------------------------------------------------------------- identities

/// CapCert (5.3): payload 159 B then sig over "obre1-cap-v1" || payload.
#[allow(clippy::too_many_arguments)]
pub fn make_cert(room: &[u8; 32], cap_id: &[u8; 16], subject: &[u8; 32], kx: &[u8; 32], role: u8, min_epoch: u32, expires_at: u64, flags: u8, issuer: &SigningKey) -> Vec<u8> {
    let mut p = vec![1u8];
    p.extend_from_slice(room);
    p.extend_from_slice(cap_id);
    p.extend_from_slice(subject);
    p.extend_from_slice(kx);
    p.push(role);
    p.extend_from_slice(&min_epoch.to_be_bytes());
    p.extend_from_slice(&expires_at.to_be_bytes());
    p.push(flags);
    p.extend_from_slice(&issuer.verifying_key().to_bytes());
    assert_eq!(p.len(), 159);
    let s = issuer.sign(&[&b"obre1-cap-v1"[..], &p].concat()).to_bytes();
    p.extend_from_slice(&s);
    p
}

/// SHA-256("obre1-sponsored-cap-v1" || sponsor cap_id || subject_pub)[0..16] (E-A1).
pub fn sponsored_cap(sponsor: &[u8; 16], subject: &[u8; 32]) -> [u8; 16] {
    sha(&[b"obre1-sponsored-cap-v1", sponsor, subject])[..16].try_into().unwrap()
}

/// Peak resident set (VmHWM, KiB) of a process.
pub fn vm_hwm_kib(pid: u32) -> u64 {
    let s = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap_or_default();
    s.lines().find(|l| l.starts_with("VmHWM:")).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse().ok()).unwrap_or(0)
}

/// Mutant named by AKILL_MUTANT for this test run (6.2), passed to the relay through Limits.mutants.
pub fn mutant_limits(mut l: obre1_relay::Limits) -> obre1_relay::Limits {
    if let Ok(m) = std::env::var("AKILL_MUTANT") {
        l.mutants = m.split(',').map(|s| s.to_string()).collect();
    }
    l
}
/// The same mutant for a spawned binary (OBRE1_MUTANTS, read only by a `--features mutants` build).
pub fn mutant_env() -> Vec<(&'static str, String)> {
    std::env::var("AKILL_MUTANT").map(|m| vec![("OBRE1_MUTANTS", m)]).unwrap_or_default()
}

#[derive(Clone)]
pub struct Member {
    pub sk: SigningKey,
    pub cap_id: [u8; 16],
    pub role: u8,
    /// `chain_len u8 || certs`, leaf first.
    pub chain: Vec<u8>,
}
impl Member {
    pub fn pubk(&self) -> [u8; 32] {
        self.sk.verifying_key().to_bytes()
    }
    pub fn leaf(&self) -> &[u8] {
        &self.chain[1..224]
    }
}

pub struct TRoom {
    pub id: [u8; 32],
    pub admin: Member,
    pub ws: String,
    pub http: String,
}
impl TRoom {
    pub fn member(&self, role: u8) -> Member {
        self.member_opts(role, 0, 0, 0)
    }
    pub fn link(&self) -> Member {
        self.member_opts(1, 0, 0, 1)
    }
    pub fn member_opts(&self, role: u8, min_epoch: u32, expires_at: u64, flags: u8) -> Member {
        let sk = key_from(&rand());
        let cap: [u8; 16] = rand();
        let c = make_cert(&self.id, &cap, &sk.verifying_key().to_bytes(), &rand(), role, min_epoch, expires_at, flags, &self.admin.sk);
        Member { sk, cap_id: cap, role, chain: [&[1u8][..], &c].concat() }
    }
    /// A delegated leaf under an ADMIN member (chain of 2).
    pub fn delegated(&self, mid: &Member, role: u8) -> Member {
        let sk = key_from(&rand());
        let cap: [u8; 16] = rand();
        let c = make_cert(&self.id, &cap, &sk.verifying_key().to_bytes(), &rand(), role, 0, 0, 0, &mid.sk);
        Member { sk, cap_id: cap, role, chain: [&[2u8][..], &c, mid.leaf()].concat() }
    }
    /// An ADMIN-issued agent key (flags 0x03, E-A1).
    pub fn agent(&self, role: u8, expires_at: u64) -> Member {
        self.member_opts(role, 0, expires_at, 3)
    }
    /// A sponsored agent (D18): leaf issued by a WRITE member, cap_id derived from the sponsor's.
    pub fn sponsored(&self, sponsor: &Member, role: u8, expires_at: u64) -> Member {
        let sk = key_from(&rand());
        let cap = sponsored_cap(&sponsor.cap_id, &sk.verifying_key().to_bytes());
        let c = make_cert(&self.id, &cap, &sk.verifying_key().to_bytes(), &rand(), role, 0, expires_at, 3, &sponsor.sk);
        Member { sk, cap_id: cap, role, chain: [&[2u8][..], &c, sponsor.leaf()].concat() }
    }
    pub fn ws_url(&self) -> String {
        format!("{}/v1/ws?room={}", self.ws, b64u(&self.id))
    }
    pub async fn connect(&self, m: &Member) -> Result<Client, Option<u16>> {
        self.connect_from(m, 0, 0, [0u8; 32]).await
    }
    pub async fn connect_as(&self, m: &Member, ip: &str) -> Result<Client, Option<u16>> {
        let mut c = Client::try_open_as(&self.ws_url(), self.id, Some(ip)).await.ok_or(None)?;
        c.auth(m, 0, 0, [0u8; 32]).await?;
        Ok(c)
    }
    pub async fn connect_from(&self, m: &Member, last_epoch: u32, last_seq: u64, last_hash: [u8; 32]) -> Result<Client, Option<u16>> {
        let mut c = Client::try_open(&self.ws_url(), self.id).await.ok_or(None)?;
        c.auth(m, last_epoch, last_seq, last_hash).await?;
        Ok(c)
    }
}

// ---------------------------------------------------------------- ops

/// ClientOp (5.7) with a random ciphertext of `ct_len` bytes; the relay never decrypts, so any bytes do.
pub fn op_body(room: &[u8; 32], ftype: u8, epoch: u32, m: &Member, op_id: &[u8; 16], parents: &[[u8; 32]], ct_len: usize) -> Vec<u8> {
    let mut ct = vec![0u8; ct_len];
    getrandom::getrandom(&mut ct).unwrap();
    let t_commit: [u8; 32] = rand();
    op_body_with(room, ftype, epoch, &m.sk, &m.cap_id, op_id, parents, &rand::<24>(), &ct, &t_commit)
}

#[allow(clippy::too_many_arguments)]
pub fn op_body_with(room: &[u8; 32], ftype: u8, epoch: u32, sk: &SigningKey, cap_id: &[u8; 16], op_id: &[u8; 16], parents: &[[u8; 32]], nonce: &[u8; 24], ct: &[u8], t_commit: &[u8; 32]) -> Vec<u8> {
    // chain binding (5.8 b): last_seq 0 and a zero chain16, the fresh-head attestation; relay tests
    // do not exercise the client-side binding check, so any consistent value would do.
    let mut aad = vec![2u8, ftype];
    aad.extend_from_slice(room);
    aad.extend_from_slice(&epoch.to_be_bytes());
    aad.extend_from_slice(op_id);
    aad.extend_from_slice(cap_id);
    aad.extend_from_slice(&0u64.to_be_bytes());
    aad.extend_from_slice(&[0u8; 16]);
    aad.push(parents.len() as u8);
    for p in parents {
        aad.extend_from_slice(p);
    }
    let msg = [&b"obre1-op-v1"[..], &aad, &sha(&[ct, t_commit])].concat();
    let sig = sk.sign(&msg).to_bytes();
    let mut b = Vec::with_capacity(ct.len() + 224);
    b.extend_from_slice(op_id);
    b.extend_from_slice(cap_id);
    b.extend_from_slice(&0u64.to_be_bytes());
    b.extend_from_slice(&[0u8; 16]);
    b.push(parents.len() as u8);
    for p in parents {
        b.extend_from_slice(p);
    }
    b.extend_from_slice(nonce);
    b.extend_from_slice(&(ct.len() as u32).to_be_bytes());
    b.extend_from_slice(ct);
    b.extend_from_slice(t_commit);
    b.extend_from_slice(&sig);
    b
}

/// StampRecord (5.14) with a random sealed body.
pub fn stamp_body(device_tag: &[u8; 16], file_tag: &[u8; 16], slot: u8) -> Vec<u8> {
    let ct: [u8; 64] = rand();
    [&device_tag[..], file_tag, &[slot], &rand::<24>(), &64u32.to_be_bytes(), &ct].concat()
}

// ---------------------------------------------------------------- frames and client

#[derive(Debug, Clone)]
pub struct Frame {
    pub t: u8,
    pub epoch: u32,
    pub req: u32,
    pub body: Vec<u8>,
}
impl Frame {
    pub fn err_code(&self) -> Option<u16> {
        (self.t == ft::ERROR).then(|| wire::be16(&self.body))
    }
}

pub fn parse(b: &[u8]) -> Frame {
    assert!(b.len() >= 16, "short frame");
    assert_eq!(&b[..1], &[1]);
    let len = wire::be32(&b[8..]) as usize;
    assert_eq!(b.len(), 16 + len, "body_len");
    Frame { t: b[1], epoch: wire::be32(&b[4..]), req: wire::be32(&b[12..]), body: b[16..].to_vec() }
}

/// What a socket ended with.
#[derive(Debug, PartialEq, Eq)]
pub enum End {
    Closed,
    Timeout,
}

pub struct Client {
    pub ws: Ws,
    pub room: [u8; 32],
    pub epoch: u32,
    pub conn_id: u32,
    pub role: u8,
    pub plan: u8,
    pub challenge: Vec<u8>,
    /// Frames from AUTH_OK through SYNC_DONE (inclusive).
    pub sync: Vec<Frame>,
    pub head_seq: u64,
    pub head_hash: [u8; 32],
}

impl Client {
    pub async fn open(url: &str, room: [u8; 32]) -> Client {
        Client::try_open(url, room).await.expect("ws connect")
    }

    pub async fn try_open(url: &str, room: [u8; 32]) -> Option<Client> {
        Client::try_open_as(url, room, None).await
    }

    /// `ip`: sent as CF-Connecting-IP, which a loopback relay takes as the client address (SPEC 5.17 E5).
    pub async fn try_open_as(url: &str, room: [u8; 32], ip: Option<&str>) -> Option<Client> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut rq = url.into_client_request().ok()?;
        if let Some(ip) = ip {
            rq.headers_mut().insert("cf-connecting-ip", ip.parse().ok()?);
        }
        if let Some(hv) = host_override() {
            rq.headers_mut().insert("host", hv.parse().ok()?);
        }
        let cfg = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default().read_buffer_size(16 * 1024).write_buffer_size(16 * 1024);
        let (ws, _) = tokio_tungstenite::connect_async_with_config(rq, Some(cfg), true).await.ok()?;
        Some(Client { ws, room, epoch: 0, conn_id: 0, role: 0, plan: 0, challenge: vec![], sync: vec![], head_seq: 0, head_hash: [0; 32] })
    }

    pub async fn auth(&mut self, m: &Member, last_epoch: u32, last_seq: u64, last_hash: [u8; 32]) -> Result<(), Option<u16>> {
        let ch = self.recv().await.ok_or(None)?;
        if ch.t != ft::AUTH_CHALLENGE {
            return Err(ch.err_code());
        }
        assert_eq!(ch.body.len(), 132);
        self.epoch = ch.epoch;
        self.challenge = ch.body.clone();
        let nonce = &ch.body[..32];
        let cur_epoch = wire::be32(&ch.body[32..]);
        let proof = m.sk.sign(&[&b"obre1-auth-v1"[..], &self.room, nonce, &cur_epoch.to_be_bytes()].concat()).to_bytes();
        let body = [&m.chain[..], &proof, &last_epoch.to_be_bytes(), &last_seq.to_be_bytes(), &last_hash].concat();
        self.send(ft::AUTH_RESPONSE, cur_epoch, 0, &body).await;
        loop {
            let f = self.recv().await.ok_or(None)?;
            if let Some(c) = f.err_code() {
                return Err(Some(c));
            }
            if f.t == ft::AUTH_OK {
                self.conn_id = wire::be32(&f.body);
                self.role = f.body[4];
                self.plan = f.body[5];
            }
            let done = f.t == ft::SYNC_DONE;
            if done {
                self.head_seq = wire::be64(&f.body);
                self.head_hash = wire::a32(&f.body[8..]);
            }
            self.epoch = f.epoch;
            self.sync.push(f);
            if done {
                return Ok(());
            }
        }
    }

    pub fn challenge_head(&self) -> (u32, u64, [u8; 32], [u8; 16], u64, [u8; 32]) {
        let b = &self.challenge;
        (wire::be32(&b[32..]), wire::be64(&b[36..]), wire::a32(&b[44..]), wire::a16(&b[76..]), wire::be64(&b[92..]), wire::a32(&b[100..]))
    }

    pub async fn send(&mut self, t: u8, epoch: u32, req: u32, body: &[u8]) {
        self.send_raw(wire::encode(t, epoch, req, body)).await;
    }
    pub async fn send_raw(&mut self, b: Vec<u8>) {
        let _ = self.ws.send(Message::Binary(b.into())).await;
    }
    pub async fn recv(&mut self) -> Option<Frame> {
        self.recv_within(Duration::from_secs(5)).await.ok()
    }
    /// Ok(frame), Err(Closed) or Err(Timeout). Skips PING (answered) and non-binary messages.
    pub async fn recv_within(&mut self, d: Duration) -> Result<Frame, End> {
        let deadline = tokio::time::Instant::now() + d;
        loop {
            match tokio::time::timeout_at(deadline, self.ws.next()).await {
                Err(_) => return Err(End::Timeout),
                Ok(None) | Ok(Some(Err(_))) => return Err(End::Closed),
                Ok(Some(Ok(Message::Binary(b)))) => {
                    let f = parse(&b);
                    if f.t == ft::PING {
                        self.send(ft::PONG, f.epoch, f.req, &f.body.clone()).await;
                        continue;
                    }
                    return Ok(f);
                }
                Ok(Some(Ok(Message::Close(_)))) => return Err(End::Closed),
                Ok(Some(Ok(_))) => continue,
            }
        }
    }
    /// Next frame of type `t`, failing on anything else except frames listed in `skip`.
    /// Next frame that is not a room broadcast (CAP_CERTS, OP_FANOUT, CHECKPOINT_STATUS, STAMP_FANOUT,
    /// EPHEMERAL, SYNC_CHECKPOINT, PEER_GONE) unless `want` is that type.
    pub async fn next_skipping(&mut self, want: u8) -> Option<Frame> {
        const BCAST: [u8; 7] = [ft::CAP_CERTS, ft::OP_FANOUT, ft::CHECKPOINT_STATUS, ft::STAMP_FANOUT, ft::EPHEMERAL, ft::SYNC_CHECKPOINT, ft::PEER_GONE];
        loop {
            let f = self.recv().await?;
            if f.t != want && BCAST.contains(&f.t) {
                continue;
            }
            return Some(f);
        }
    }
    pub async fn expect(&mut self, t: u8) -> Frame {
        let f = self.next_skipping(t).await.unwrap_or_else(|| panic!("expected frame 0x{t:02x}, got nothing"));
        assert_eq!(f.t, t, "expected 0x{t:02x}, got 0x{:02x} {:?}", f.t, f.err_code());
        f
    }
    pub async fn expect_error(&mut self, code: u16) -> Frame {
        let f = self.next_skipping(ft::ERROR).await.unwrap_or_else(|| panic!("expected ERROR {code}, got nothing"));
        assert_eq!(f.err_code(), Some(code), "frame 0x{:02x}", f.t);
        f
    }
    /// The socket is closed within `d` (frames before the close are returned).
    pub async fn closed_within(&mut self, d: Duration) -> Result<Vec<Frame>, Vec<Frame>> {
        let mut seen = vec![];
        let deadline = tokio::time::Instant::now() + d;
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match self.recv_within(left).await {
                Ok(f) => seen.push(f),
                Err(End::Closed) => return Ok(seen),
                Err(End::Timeout) => return Err(seen),
            }
        }
    }
    /// Read and drop frames until the socket is quiet for 150 ms.
    pub async fn drain(&mut self) -> Vec<Frame> {
        let mut v = vec![];
        while let Ok(f) = self.recv_within(Duration::from_millis(150)).await {
            v.push(f);
        }
        v
    }
    /// Nothing arrives for `d`.
    pub async fn quiet_for(&mut self, d: Duration) -> bool {
        matches!(self.recv_within(d).await, Err(End::Timeout))
    }

    /// Send an op and wait for its OP_ACK. Returns (seq, chain_hash).
    pub async fn put_op(&mut self, body: &[u8], req: u32) -> (u64, [u8; 32]) {
        self.send(ft::OP_DELTA, self.epoch, req, body).await;
        loop {
            let f = self.recv().await.expect("OP_ACK");
            if f.t == ft::OP_ACK {
                assert_eq!(&f.body[..16], &body[..16], "acked op_id");
                assert_eq!(f.req, req);
                return (wire::be64(&f.body[16..]), wire::a32(&f.body[24..]));
            }
            assert!(f.t == ft::OP_FANOUT || f.t == ft::CAP_CERTS || f.t == ft::STAMP_FANOUT || f.t == ft::PEER_GONE, "unexpected 0x{:02x} {:?}", f.t, f.err_code());
        }
    }
}

/// Parse an OP_BATCH body to entries.
pub fn batch_entries(body: &[u8]) -> Vec<wire::SeqEntry> {
    let mut r = wire::Rd::new(body);
    let n = r.u32().unwrap();
    let v: Vec<_> = (0..n).map(|_| wire::SeqEntry::parse(&mut r).unwrap()).collect();
    r.end().unwrap();
    v
}
pub fn fanout_entry(body: &[u8]) -> wire::SeqEntry {
    let mut r = wire::Rd::new(body);
    let e = wire::SeqEntry::parse(&mut r).unwrap();
    r.end().unwrap();
    e
}
/// CAP_CERTS body to the list of leaf cap_ids it carries.
pub fn cap_cert_ids(body: &[u8]) -> Vec<[u8; 16]> {
    let mut r = wire::Rd::new(body);
    let n = r.u16().unwrap();
    let mut out = vec![];
    for _ in 0..n {
        let chain = wire::parse_chain(&mut r).unwrap();
        out.push(chain[0].cap_id);
    }
    r.end().unwrap();
    out
}

// ---------------------------------------------------------------- HTTP (B10)

pub fn http_auth(m: &Member, method: &str, path: &str, ts: u64, body: &[u8]) -> Vec<(&'static str, String)> {
    let csha = sha(&[body]);
    let msg = [&b"obre1-http-v1"[..], method.as_bytes(), &[0], path.as_bytes(), &[0], &ts.to_be_bytes(), &csha].concat();
    let sig = m.sk.sign(&msg).to_bytes();
    vec![
        ("authorization", format!("OBRE1 {}.{}.{}", b64u(&m.cap_id), ts, b64u(&sig))),
        ("x-obre1-chain", b64u(&m.chain)),
        ("x-obre1-content-sha256", b64u(&csha)),
    ]
}

pub async fn http_send(base: &str, m: &Member, method: &str, path: &str, ts: u64, body: Vec<u8>) -> reqwest::Response {
    let c = client();
    let mut rq = c.request(reqwest::Method::from_bytes(method.as_bytes()).unwrap(), format!("{base}{path}"));
    for (k, v) in http_auth(m, method, path, ts, &body) {
        rq = rq.header(k, v);
    }
    rq.body(body).send().await.unwrap()
}

/// CheckpointHeader (5.11) for a blob, plus author sig, as a CHECKPOINT_COMMIT body.
#[allow(clippy::too_many_arguments)]
pub fn ckpt_commit_body(room: &[u8; 32], epoch: u32, id: &[u8; 16], prev: &[u8; 16], covers_seq: u64, covers_hash: &[u8; 32], digest: &[u8; 32], blob: &[u8], author: &Member) -> Vec<u8> {
    let mut h = vec![1u8];
    h.extend_from_slice(room);
    h.extend_from_slice(&epoch.to_be_bytes());
    h.extend_from_slice(id);
    h.extend_from_slice(prev);
    h.extend_from_slice(&covers_seq.to_be_bytes());
    h.extend_from_slice(covers_hash);
    h.extend_from_slice(digest);
    h.extend_from_slice(&rand::<16>());
    h.extend_from_slice(&sha(&[blob]));
    h.extend_from_slice(&(blob.len() as u64).to_be_bytes());
    h.extend_from_slice(&author.cap_id);
    assert_eq!(h.len(), 213);
    let s = author.sk.sign(&[&b"obre1-ckpt-v1"[..], &h].concat()).to_bytes();
    [&h[..], &s].concat()
}

pub fn attest_body(label: &[u8], room: &[u8; 32], ckpt: &[u8; 16], digest: &[u8; 32], m: &Member) -> Vec<u8> {
    let s = m.sk.sign(&[label, room, ckpt, digest, &m.cap_id].concat()).to_bytes();
    [&ckpt[..], digest, &m.cap_id, &s].concat()
}

/// EpochRecord (5.10): no wraps (the relay checks structure, issuer and signature only), source 1, no ext.
pub fn epoch_record(room: &[u8; 32], new_epoch: u32, prev_hash: &[u8; 32], revoked: &[[u8; 16]], wraps: &[[u8; 16]], issuer: &SigningKey) -> Vec<u8> {
    epoch_record_ext(room, new_epoch, prev_hash, revoked, wraps, &[], issuer)
}

/// EpochRecord with `ext` TLV bytes (type u8 || len u16 || value)*.
pub fn epoch_record_ext(room: &[u8; 32], new_epoch: u32, prev_hash: &[u8; 32], revoked: &[[u8; 16]], wraps: &[[u8; 16]], ext: &[u8], issuer: &SigningKey) -> Vec<u8> {
    let mut rv = revoked.to_vec();
    rv.sort();
    let mut wc = wraps.to_vec();
    wc.sort();
    let mut b = vec![1u8];
    b.extend_from_slice(room);
    b.extend_from_slice(&new_epoch.to_be_bytes());
    b.extend_from_slice(prev_hash);
    b.extend_from_slice(&(rv.len() as u16).to_be_bytes());
    for r in &rv {
        b.extend_from_slice(r);
    }
    b.extend_from_slice(&(wc.len() as u16).to_be_bytes());
    for c in &wc {
        b.extend_from_slice(c);
        b.extend_from_slice(&rand::<104>());
    }
    b.extend_from_slice(&rand::<72>());
    b.push(1);
    b.extend_from_slice(&(ext.len() as u16).to_be_bytes());
    b.extend_from_slice(ext);
    b.extend_from_slice(&issuer.verifying_key().to_bytes());
    let s = issuer.sign(&[&b"obre1-epoch-v1"[..], &b].concat()).to_bytes();
    b.extend_from_slice(&s);
    b
}


/// Serialize the timing-sensitive relay tests across test binaries and parallel test threads.
/// The lock is a flock on a shared file, so it works both inside one test binary and across them.
pub struct TimingLock(std::fs::File);
impl Drop for TimingLock {
    fn drop(&mut self) {
        unsafe { libc::flock(std::os::fd::AsRawFd::as_raw_fd(&self.0), libc::LOCK_UN) };
    }
}
pub fn timing_lock() -> TimingLock {
    let f = std::fs::OpenOptions::new().create(true).read(true).write(true).open("/tmp/obre1-relay-timing.lock").unwrap();
    unsafe { libc::flock(std::os::fd::AsRawFd::as_raw_fd(&f), libc::LOCK_EX) };
    TimingLock(f)
}

// ---------------------------------------------------------------- load (AKILL-05, AKILL-06, LOAD-01)

#[derive(Default, Debug)]
pub struct Pump {
    pub acked: u64,
    pub limited: u64,
    pub other: Vec<u16>,
    /// OP_DELTA to OP_ACK, ms.
    pub lat_ms: Vec<f64>,
    /// (seq, ack time) per acked op.
    pub acks: Vec<(u64, std::time::Instant)>,
    pub closed: bool,
    /// When the closing ERROR (or the close) was read.
    pub closed_at: Option<std::time::Instant>,
}

/// Send OP_DELTAs of `ct` ciphertext bytes at `rate` per second for `dur`, one at a time (each waits for
/// its OP_ACK or ERROR), skipping room broadcasts. A paced sender never bursts to catch up.
pub async fn pump(c: Client, m: Member, rate: f64, dur: Duration, ct: usize) -> (Client, Pump) {
    pump_p(c, m, rate, dur, ct, 0.0).await
}

/// `pump`, also sending presence (EPHEMERAL, 184 B) at `presence_hz` on the same socket between ops.
pub async fn pump_p(mut c: Client, m: Member, rate: f64, dur: Duration, ct: usize, presence_hz: f64) -> (Client, Pump) {
    let start = tokio::time::Instant::now();
    let pgap = (presence_hz > 0.0).then(|| Duration::from_secs_f64(1.0 / presence_hz));
    let mut pnext = start;
    let gap = Duration::from_secs_f64(1.0 / rate);
    let mut next = start;
    let mut st = Pump::default();
    let mut i = 1u32;
    while start.elapsed() < dur {
        // Between ops, read what arrives, so a closing ERROR is seen when it comes.
        loop {
            if let Some(g) = pgap {
                if tokio::time::Instant::now() >= pnext {
                    let mut body = m.cap_id.to_vec();
                    body.extend_from_slice(&[7u8; 168]);
                    c.send(ft::EPHEMERAL, c.epoch, 0, &body).await;
                    pnext += g;
                }
            }
            let until = if pgap.is_some() { next.min(pnext) } else { next };
            let left = until.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                if tokio::time::Instant::now() >= next {
                    break;
                }
                continue;
            }
            match c.recv_within(left).await {
                Ok(f) if f.t == ft::ERROR && f.req == 0 && wire::err::closes(wire::be16(&f.body)) => {
                    st.other.push(wire::be16(&f.body));
                    st.closed = true;
                    st.closed_at = Some(std::time::Instant::now());
                    return (c, st);
                }
                Ok(_) => continue,
                Err(End::Timeout) if tokio::time::Instant::now() >= next => break,
                Err(End::Timeout) => continue,
                Err(End::Closed) => {
                    st.closed = true;
                    st.closed_at = Some(std::time::Instant::now());
                    return (c, st);
                }
            }
        }
        next += gap;
        let now = tokio::time::Instant::now();
        if next < now {
            next = now;
        }
        let body = op_body(&c.room, ft::OP_DELTA, c.epoch, &m, &rand(), &[], ct);
        let t0 = std::time::Instant::now();
        c.send(ft::OP_DELTA, c.epoch, i, &body).await;
        loop {
            match c.recv_within(Duration::from_secs(3)).await {
                Ok(f) if f.t == ft::OP_ACK && f.body[..16] == body[..16] => {
                    st.acked += 1;
                    st.lat_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
                    st.acks.push((wire::be64(&f.body[16..]), std::time::Instant::now()));
                    break;
                }
                // req 0: an ERROR the relay sends on its own (revocation, expiry) before it closes.
                Ok(f) if f.t == ft::ERROR && (f.req == i || (f.req == 0 && wire::err::closes(wire::be16(&f.body)))) => {
                    let code = wire::be16(&f.body);
                    if code == 4 {
                        st.limited += 1;
                    } else {
                        st.other.push(code);
                    }
                    if wire::err::closes(code) {
                        st.closed = true;
                        st.closed_at = Some(std::time::Instant::now());
                        return (c, st);
                    }
                    break;
                }
                Ok(_) => continue,
                Err(_) => {
                    st.closed = true;
                    st.closed_at = Some(std::time::Instant::now());
                    return (c, st);
                }
            }
        }
        i += 1;
    }
    (c, st)
}

/// Run `f` on its own OS thread and current-thread runtime, so a latency probe is not queued behind
/// the test's own load generators.
pub fn on_own_thread<T: Send + 'static>(f: impl std::future::Future<Output = T> + Send + 'static) -> std::thread::JoinHandle<T> {
    std::thread::spawn(move || tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f))
}

pub fn pct(v: &[f64], p: f64) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    let mut s = v.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap());
    s[((s.len() as f64 - 1.0) * p).round() as usize]
}

/// People's OP_DELTA to OP_ACK latency (AKILL-05/06, LOAD-01: p50 <= 5 ms, p99 <= 25 ms). The spec bound
/// is asserted with OBRE1_SPEC_LATENCY=1, on a box where the load generator does not share the relay's
/// cores; otherwise it is printed as a SPEC-LATENCY line and a regression bound is asserted (p50 <= 25 ms,
/// p99 <= OBRE1_LAT_P99_MS, default 250 ms).
#[allow(dead_code)]
pub fn check_latency(what: &str, lat: &[f64]) {
    check_latency_cap(what, lat, None, None)
}

/// `check_latency` with an explicit regression bound for the test's load class. Durable commits put one
/// WAL fsync on every ack, so a test whose room writes megabyte frames beside the probe sets a cap at its
/// hardware floor instead of the light-load default.
#[allow(dead_code)]
pub fn check_latency_cap(what: &str, lat: &[f64], cap50_in: Option<f64>, cap99_in: Option<f64>) {
    let (p50, p99) = (pct(lat, 0.5), pct(lat, 0.99));
    let spec = p50 <= 5.0 && p99 <= 25.0;
    eprintln!("SPEC-LATENCY {what}: {} p50 {p50:.1} p99 {p99:.1} ms over {} samples", if spec { "within" } else { "OVER" }, lat.len());
    if std::env::var("OBRE1_SPEC_LATENCY").is_ok_and(|v| v == "1") {
        assert!(spec, "{what}: p50 {p50:.1} p99 {p99:.1} ms, spec p50 <= 5 p99 <= 25");
    } else {
        // Regression bound, not the spec target. A durable commit (PRAGMA synchronous FULL) costs one
        // WAL fsync per batch, and on a box whose fsync runs 2 to 30 ms the ack carries that cost. Tests
        // that fan megabyte frames out or run beside other write load set OBRE1_LAT_P50_MS/OBRE1_LAT_P99_MS
        // to their hardware floor; the defaults keep the pre-durability bar for light load.
        let cap: f64 = cap99_in.or_else(|| std::env::var("OBRE1_LAT_P99_MS").ok().and_then(|v| v.parse().ok())).unwrap_or(250.0);
        let cap50: f64 = cap50_in.or_else(|| std::env::var("OBRE1_LAT_P50_MS").ok().and_then(|v| v.parse().ok())).unwrap_or(25.0);
        assert!(p50 <= cap50 && p99 <= cap, "{what}: p50 {p50:.1} p99 {p99:.1} ms past the regression bound (p50 <= {cap50}, p99 <= {cap})");
    }
}

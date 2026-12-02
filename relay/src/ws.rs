//! WebSocket socket task: pre-auth guard, handshake, per-socket checks (5.1, 5.6, 5.7, 5.17).

use crate::room::{Authed, Cmd, Out, SockTx, SyncPlan};
use crate::wire::{self, err, ft};
use crate::{sig, RoomRef, Shared};
use axum::extract::ws::{Message, WebSocket};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep_until, Duration, Instant};

pub struct Bucket {
    rate: f64,
    burst: f64,
    tokens: f64,
    at: Instant,
}
impl Bucket {
    pub fn new(rate: f64, burst: f64) -> Self {
        Bucket { rate, burst, tokens: burst, at: Instant::now() }
    }
    fn refill(&mut self) {
        let now = Instant::now();
        self.tokens = (self.tokens + now.duration_since(self.at).as_secs_f64() * self.rate).min(self.burst);
        self.at = now;
    }
    /// At least `n` tokens now (refilled first); takes none.
    pub fn has(&mut self, n: f64) -> bool {
        self.refill();
        self.tokens >= n.min(self.burst)
    }
    /// Takes `n` tokens (call after `has`).
    pub fn take_n(&mut self, n: f64) {
        self.tokens = (self.tokens - n.min(self.burst)).max(-self.burst);
    }
    pub fn take(&mut self) -> bool {
        let now = Instant::now();
        self.tokens = (self.tokens + now.duration_since(self.at).as_secs_f64() * self.rate).min(self.burst);
        self.at = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

pub struct PreauthGuard {
    sh: Arc<Shared>,
    key: Option<([u8; 32], String)>,
}
impl PreauthGuard {
    /// None when the per-IP pre-auth cap for this room is reached.
    pub fn acquire(sh: &Arc<Shared>, room: [u8; 32], ip: String) -> Option<PreauthGuard> {
        let mut m = sh.preauth.lock().unwrap();
        let mut g = sh.preauth_ip.lock().unwrap();
        // AINV-06: also a cap per IP over all rooms.
        if g.get(&ip).is_some_and(|n| *n >= sh.limits.preauth_per_ip) {
            return None;
        }
        let n = m.entry((room, ip.clone())).or_insert(0);
        if *n >= sh.limits.preauth_per_ip_room {
            return None;
        }
        *n += 1;
        *g.entry(ip.clone()).or_insert(0) += 1;
        Some(PreauthGuard { sh: sh.clone(), key: Some((room, ip)) })
    }
    fn release(&mut self) {
        if let Some(k) = self.key.take() {
            let mut m = self.sh.preauth.lock().unwrap();
            if let Some(n) = m.get_mut(&k) {
                *n -= 1;
                if *n == 0 {
                    m.remove(&k);
                }
            }
            let mut g = self.sh.preauth_ip.lock().unwrap();
            if let Some(n) = g.get_mut(&k.1) {
                *n -= 1;
                if *n == 0 {
                    g.remove(&k.1);
                }
            }
        }
    }
}
impl Drop for PreauthGuard {
    fn drop(&mut self) {
        self.release();
    }
}

/// An ERROR frame then Close, given at most CLOSE_WAIT: a peer that does not take them is dropped.
async fn send_close(ws: &mut WebSocket, frame: Vec<u8>) {
    let _ = tokio::time::timeout(CLOSE_WAIT, async {
        ws.send(Message::Binary(frame.into())).await?;
        ws.send(Message::Close(None)).await
    })
    .await;
}

/// How long a closing frame may take to leave before the socket is dropped anyway.
const CLOSE_WAIT: Duration = Duration::from_secs(1);
/// On revocation, the queued frames (ERROR 7 last) and Close get this long; KILL-06 wants the
/// socket gone within 100 ms of the EPOCH_ROTATE.
const REVOKE_DRAIN: Duration = Duration::from_millis(50);

enum W {
    Ok,
    Gone,
    Kill,
}

/// One write after AUTH_OK, raced against the kill signal (outbound bound passed, or revoked) and a
/// deadline, so a peer whose TCP window stays shut cannot hold the task, its queue or its room pin
/// (design-gate C36). Gone: the peer is gone or the deadline passed; the socket ends.
async fn write(ws: &mut WebSocket, m: Message, kill: &tokio::sync::Notify, until: Instant) -> W {
    tokio::select! {
        biased;
        _ = kill.notified() => W::Kill,
        r = ws.send(m) => if r.is_ok() { W::Ok } else { W::Gone },
        _ = sleep_until(until) => W::Gone,
    }
}

/// The socket was killed. Past its outbound bound: drop the queue, Close 1013 (try again later; the
/// peer reconnects and catches up from its last seq). Revoked: the queued frames (ERROR 7 last) and
/// Close within REVOKE_DRAIN, else dropped.
async fn on_kill(ws: &mut WebSocket, rx: &mut mpsc::UnboundedReceiver<Out>, overflow: bool) {
    if overflow {
        while rx.try_recv().is_ok() {}
        let cf = axum::extract::ws::CloseFrame { code: 1013, reason: "".into() };
        let _ = tokio::time::timeout(CLOSE_WAIT, ws.send(Message::Close(Some(cf)))).await;
        return;
    }
    let _ = tokio::time::timeout(REVOKE_DRAIN, async {
        while let Ok(o) = rx.try_recv() {
            match o {
                Out::Frame(q) => ws.send(Message::Binary(q.f.clone())).await?,
                Out::Sync(_) => {}
                Out::Close => break,
            }
        }
        ws.send(Message::Close(None)).await
    })
    .await;
}

pub async fn run(sh: Arc<Shared>, mut ws: WebSocket, room_id: [u8; 32], mut guard: PreauthGuard) {
    let lim = sh.limits.clone();
    let deadline = Instant::now() + Duration::from_millis(lim.auth_timeout_ms);
    let Some(room) = sh.room(&room_id).map(|r| Leave { room: r, id: None }) else {
        let _ = ws.send(Message::Binary(wire::error_frame(err::ROOM_NOT_FOUND, 0, 0).into())).await;
        let _ = tokio::time::timeout_at(deadline, async { while let Some(Ok(_)) = ws.recv().await {} }).await;
        return;
    };
    let mut nonce = [0u8; 32];
    getrandom::getrandom(&mut nonce).unwrap();
    let (ctx, crx) = oneshot::channel();
    if room.send(Cmd::Challenge { nonce, reply: ctx }).is_err() {
        return;
    }
    let Ok(ch) = crx.await else { return };
    let mut cur_epoch = ch.cur_epoch;
    if !matches!(tokio::time::timeout_at(deadline, ws.send(Message::Binary(wire::encode(ft::AUTH_CHALLENGE, ch.cur_epoch, 0, &ch.body).into()))).await, Ok(Ok(()))) {
        return;
    }
    // ---- pre-auth: exactly one AUTH_RESPONSE, <= 4 KiB, within 10 s; garbage closes on the first bad frame.
    let msg = loop {
        match tokio::time::timeout_at(deadline, ws.recv()).await {
            Err(_) | Ok(None) | Ok(Some(Err(_))) => return,
            Ok(Some(Ok(Message::Binary(b)))) => break b,
            Ok(Some(Ok(Message::Ping(_)))) | Ok(Some(Ok(Message::Pong(_)))) => continue,
            Ok(Some(Ok(_))) => return send_close(&mut ws, wire::error_frame(err::BAD_FRAME, cur_epoch, 0)).await,
        }
    };
    if msg.len() > lim.preauth_frame_max {
        return send_close(&mut ws, wire::error_frame(err::FRAME_TOO_LARGE, cur_epoch, 0)).await;
    }
    let (h, body) = match wire::parse_frame(&msg) {
        Ok(x) => x,
        Err(c) => return send_close(&mut ws, wire::error_frame(c, cur_epoch, 0)).await,
    };
    if h.ftype != ft::AUTH_RESPONSE {
        return send_close(&mut ws, wire::error_frame(err::BAD_FRAME, cur_epoch, h.request_id)).await;
    }
    let ar = match wire::parse_auth_response(body) {
        Ok(a) => a,
        Err(c) => return send_close(&mut ws, wire::error_frame(c, cur_epoch, h.request_id)).await,
    };
    // Join work (signature checks here, the sync below) holds a slot, see Shared::sync_slots.
    let Ok(_slot) = sh.sync_slots.acquire().await else { return };
    let leaf = match sig::validate_chain(&ar.chain, &room_id, &ch.admin_pub, |_| false) {
        Ok(l) => l,
        Err(c) => return send_close(&mut ws, wire::error_frame(c, cur_epoch, h.request_id)).await,
    };
    let proof_msg = [&b"obre1-auth-v1"[..], &room_id, &nonce, &ch.cur_epoch.to_be_bytes()].concat();
    if !sig::verify(&leaf.subject_pub, &proof_msg, &ar.proof_sig) {
        return send_close(&mut ws, wire::error_frame(err::AUTH_FAILED, cur_epoch, h.request_id)).await;
    }
    let (tx, mut rx) = mpsc::unbounded_channel::<Out>();
    let mut sock = if lim.mutant("outbound256MiB") {
        SockTx::new(tx, sh.outbound.clone(), 256 * wire::MIB, usize::MAX, lim.outbound_global_floor)
    } else {
        SockTx::new(tx, sh.outbound.clone(), lim.outbound_max, lim.outbound_global_max, lim.outbound_global_floor)
    };
    sock.copy = lim.mutant("vecCloneFanout");
    let (kill, overflow) = (sock.kill.clone(), sock.overflow.clone());
    let id = sh.next_sock.fetch_add(1, Ordering::Relaxed);
    let (atx, arx) = oneshot::channel();
    let mut room = room;
    room.id = Some(id);
    let _ = room.send(Cmd::Auth { id, sock, chain: ar.chain, chain_bytes: ar.chain_bytes, last_seq: ar.client_last_seq, last_hash: ar.client_last_hash, reply: atx });
    let a: Authed = match arx.await {
        Ok(Ok(a)) => a,
        Ok(Err(c)) => return send_close(&mut ws, wire::error_frame(c, cur_epoch, h.request_id)).await,
        Err(_) => return,
    };
    guard.release();
    drop(_slot);
    let _live = Live::new(&sh.live_sockets);
    let expiry = if a.expires_at == 0 {
        None
    } else {
        let now_s = sh.clock.now_ms() / 1000;
        // An expiry past what Instant can hold (u64::MAX is legal) never fires.
        Instant::now().checked_add(Duration::from_secs(a.expires_at.saturating_sub(now_s)))
    };
    // A write may take until the idle window passes, and never past the cert's expiry.
    let wdl = || {
        let t = Instant::now() + Duration::from_millis(lim.idle_close_ms);
        expiry.map_or(t, |e| t.min(e))
    };
    // Every write below: Ok goes on, Gone ends the socket, Kill ends it through on_kill.
    macro_rules! put {
        ($m:expr) => {
            match write(&mut ws, $m, &kill, wdl()).await {
                W::Ok => {}
                W::Gone => return,
                W::Kill => return on_kill(&mut ws, &mut rx, overflow.load(Ordering::Relaxed)).await,
            }
        };
    }
    match stream(&sh, &mut ws, room_id, a.sync, &kill, &wdl).await {
        W::Ok => {}
        W::Gone => return,
        W::Kill => return on_kill(&mut ws, &mut rx, overflow.load(Ordering::Relaxed)).await,
    }
    let mut op_bucket = Bucket::new(lim.op_rate, lim.op_burst);
    let mut eph_bucket = Bucket::new(lim.eph_rate, lim.eph_burst);
    // AINV-06: a SYNC_REQ streams from SQLite, so each socket may ask 2/s.
    let mut sync_bucket = Bucket::new(lim.sync_req_rate, lim.sync_req_burst);
    let mut idle = Instant::now() + Duration::from_millis(lim.idle_close_ms);
    loop {
        tokio::select! {
            biased;
            _ = kill.notified() => return on_kill(&mut ws, &mut rx, overflow.load(Ordering::Relaxed)).await,
            o = rx.recv() => match o {
                Some(Out::Frame(q)) => {
                    let f = &q.f;
                    if f[1] == ft::OP_FANOUT && f[4..8] != [0,0,0,0] { cur_epoch = wire::be32(&f[4..8]); }
                    put!(Message::Binary(q.f.clone()));
                }
                Some(Out::Sync(p)) => match stream(&sh, &mut ws, room_id, *p, &kill, &wdl).await {
                    W::Ok => {}
                    W::Gone => return,
                    W::Kill => return on_kill(&mut ws, &mut rx, overflow.load(Ordering::Relaxed)).await,
                },
                Some(Out::Close) | None => { let _ = tokio::time::timeout(CLOSE_WAIT, ws.send(Message::Close(None))).await; return; }
            },
            _ = sleep_until(idle) => { let _ = tokio::time::timeout(CLOSE_WAIT, ws.send(Message::Close(None))).await; return; }
            _ = async { match expiry { Some(t) => sleep_until(t).await, None => std::future::pending().await } } => {
                return send_close(&mut ws, wire::error_frame(err::AUTH_FAILED, cur_epoch, 0)).await;
            }
            m = ws.recv() => {
                let b = match m {
                    Some(Ok(Message::Binary(b))) => b,
                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => { idle = Instant::now() + Duration::from_millis(lim.idle_close_ms); continue }
                    Some(Ok(Message::Text(_))) => return send_close(&mut ws, wire::error_frame(err::BAD_FRAME, cur_epoch, 0)).await,
                    // A message over the transport limit (its header gives the length, the body is
                    // never buffered): ERROR 3 and close, as for any frame over its cap (5.1).
                    Some(Err(e)) if too_long(&e) => return send_close(&mut ws, wire::error_frame(err::FRAME_TOO_LARGE, cur_epoch, 0)).await,
                    _ => return,
                };
                idle = Instant::now() + Duration::from_millis(lim.idle_close_ms);
                let (h, body) = match wire::parse_frame(&b) {
                    Ok(x) => x,
                    Err(c) => return send_close(&mut ws, wire::error_frame(c, cur_epoch, wire::be32(b.get(12..16).unwrap_or(&[0;4])))).await,
                };
                match h.ftype {
                    ft::PING => { put!(Message::Binary(wire::encode(ft::PONG, cur_epoch, 0, body).into())); continue }
                    ft::PONG => continue,
                    ft::OP_DELTA | ft::OP_COMMENT => {
                        let need = if h.ftype == ft::OP_DELTA { 3 } else { 2 };
                        let code = if a.role < need { Some(err::WS_CAPABILITY_DENIED) } else {
                            match wire::parse_client_op(body) {
                                Err(c) => Some(c),
                                Ok(_) if !op_bucket.take() => Some(err::RATE_LIMITED),
                                // P0-3 tail recovery: a member may carry another member's signed op bytes
                                // verbatim. The op is self-authenticating, so the room actor validates those
                                // against the author's stored chain; same-cap ops verify here as before.
                                Ok(op) if op.cap_id != a.cap_id => None,
                                Ok(op) => if sig::verify(&a.subject_pub, &op.sig_msg(h.ftype, &room_id, h.epoch), &op.sig) { None } else { Some(err::AUTH_FAILED) },
                            }
                        };
                        if let Some(c) = code {
                            let f = wire::error_frame(c, cur_epoch, h.request_id);
                            if err::closes(c) { return send_close(&mut ws, f).await; }
                            put!(Message::Binary(f.into()));
                            continue;
                        }
                    }
                    ft::EPHEMERAL => {
                        if !eph_bucket.take() {
                            put!(Message::Binary(wire::error_frame(err::RATE_LIMITED, cur_epoch, h.request_id).into()));
                            continue;
                        }
                    }
                    ft::SYNC_REQ if !sync_bucket.take() => {
                        put!(Message::Binary(wire::error_frame(err::RATE_LIMITED, cur_epoch, h.request_id).into()));
                        continue;
                    }
                    ft::SYNC_REQ | ft::CAP_QUERY | ft::STAMP_PUT | ft::CHECKPOINT_COMMIT | ft::CHECKPOINT_ATTEST | ft::CHECKPOINT_DISPUTE | ft::EPOCH_ROTATE => {}
                    _ => return send_close(&mut ws, wire::error_frame(err::BAD_FRAME, cur_epoch, h.request_id)).await,
                }
                let (dtx, drx) = oneshot::channel();
                if room.send(Cmd::Frame { id, h, body: body.to_vec(), done: dtx }).is_err() { return; }
                let _ = drx.await;
            }
        }
    }
}

/// Counts this task in Shared::live_sockets while it runs.
struct Live(Arc<std::sync::atomic::AtomicUsize>);
impl Live {
    fn new(n: &Arc<std::sync::atomic::AtomicUsize>) -> Live {
        n.fetch_add(1, Ordering::Relaxed);
        Live(n.clone())
    }
}
impl Drop for Live {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// The socket task's pin on its room; once the socket was offered to the actor (Auth), dropping it
/// sends Leave before the pin goes.
struct Leave {
    room: RoomRef,
    id: Option<u64>,
}
impl Leave {
    fn send(&self, c: Cmd) -> Result<(), ()> {
        self.room.send(c)
    }
}
impl Drop for Leave {
    fn drop(&mut self) {
        if let Some(id) = self.id {
            let _ = self.room.send(Cmd::Leave { id });
        }
    }
}

/// Write a sync plan to the socket, read in chunks off the runtime (room::stream_sync) through a
/// one-frame channel, so one chunk at a time is in RAM. Each write as `write` (kill, deadline).
async fn stream(sh: &Arc<Shared>, ws: &mut WebSocket, room_id: [u8; 32], plan: SyncPlan, kill: &tokio::sync::Notify, wdl: &impl Fn() -> Instant) -> W {
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(1);
    let sh2 = sh.clone();
    // Reading and encoding each chunk holds a join slot (Shared::sync_slots), so a flood of joins
    // cannot take the CPU from sequencing; waiting on the socket does not, so slow readers do not
    // hold up other joins.
    let h = tokio::task::spawn_blocking(move || {
        let rt = tokio::runtime::Handle::current();
        let Ok(first) = rt.block_on(sh2.sync_slots.acquire()) else { return false };
        let mut slot = Some(first);
        crate::room::stream_sync(&sh2, &room_id, &plan, &mut |f| {
            slot = None;
            let ok = tx.blocking_send(f).is_ok();
            slot = rt.block_on(sh2.sync_slots.acquire()).ok();
            ok && slot.is_some()
        })
    });
    let mut res = W::Ok;
    while let Some(f) = rx.recv().await {
        res = write(ws, Message::Binary(f.into()), kill, wdl()).await;
        if !matches!(res, W::Ok) {
            break;
        }
    }
    drop(rx);
    match (h.await.unwrap_or(false), res) {
        (_, W::Kill) => W::Kill,
        (true, W::Ok) => W::Ok,
        _ => W::Gone,
    }
}

fn too_long(e: &axum::Error) -> bool {
    std::error::Error::source(e).and_then(|s| s.downcast_ref::<tungstenite::Error>()).is_some_and(|t| matches!(t, tungstenite::Error::Capacity(_)))
}

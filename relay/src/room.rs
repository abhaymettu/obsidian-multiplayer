//! One actor task per room owns sequence order (SPEC 5.18). Sockets talk to it over a channel.

use crate::sig;
use crate::store;
use crate::wire::{self, err, ft, CapCert, Header, SeqEntry, ZERO16, ZERO32};
use crate::ws::Bucket;
use crate::Shared;
use bytes::Bytes;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot, Notify};

pub const DAY_MS: u64 = 86_400_000;

/// Queued-byte accounting for one socket; `global` is the relay-wide count of frame bytes held.
pub struct Acct {
    pub queued: AtomicUsize,
    pub global: Arc<AtomicUsize>,
}

/// A frame's bytes in the relay-wide count while any queue holds it (once, however many sockets).
pub struct FrameTok {
    len: usize,
    global: Arc<AtomicUsize>,
}
impl Drop for FrameTok {
    fn drop(&mut self) {
        self.global.fetch_sub(self.len, Ordering::Relaxed);
    }
}

/// An encoded frame that can be queued to many sockets: one buffer, counted once relay-wide.
#[derive(Clone)]
pub struct Frame {
    f: Bytes,
    tok: Arc<FrameTok>,
}
impl Frame {
    pub fn new(f: impl Into<Bytes>, global: &Arc<AtomicUsize>) -> Frame {
        let f: Bytes = f.into();
        global.fetch_add(f.len(), Ordering::Relaxed);
        Frame { tok: Arc::new(FrameTok { len: f.len(), global: global.clone() }), f }
    }
}

/// One queued frame. Dropping it, sent or not, returns its cost (length + 64) to the socket's count
/// and, with the last holder of the frame, its length to the relay-wide count.
pub struct Queued {
    pub f: Bytes,
    cost: usize,
    acct: Arc<Acct>,
    _tok: Arc<FrameTok>,
}
impl Drop for Queued {
    fn drop(&mut self) {
        self.acct.queued.fetch_sub(self.cost, Ordering::Relaxed);
    }
}

pub enum Out {
    Frame(Queued),
    /// A SYNC_REQ answer, streamed by the socket task in queue order (frames queued after it follow it).
    Sync(Box<SyncPlan>),
    Close,
}

/// The actor's handle on one authenticated socket.
#[derive(Clone)]
pub struct SockTx {
    pub tx: mpsc::UnboundedSender<Out>,
    pub acct: Arc<Acct>,
    pub kill: Arc<Notify>,
    /// Bytes queued (frame length + 64 per frame) past which the socket is closed (a stalled or receive-only peer).
    pub max: usize,
    /// Relay-wide queued bytes past which a socket holding more than `floor` is closed.
    pub global_max: usize,
    pub floor: usize,
    pub overflow: Arc<std::sync::atomic::AtomicBool>,
    /// Mutant vecCloneFanout only: each queue gets its own copy of a fan-out frame.
    pub copy: bool,
}
impl SockTx {
    pub fn new(tx: mpsc::UnboundedSender<Out>, global: Arc<AtomicUsize>, max: usize, global_max: usize, floor: usize) -> SockTx {
        SockTx { tx, acct: Arc::new(Acct { queued: AtomicUsize::new(0), global }), kill: Arc::new(Notify::new()), max, global_max, floor, overflow: Arc::new(false.into()), copy: false }
    }
    pub fn queued(&self) -> usize {
        self.acct.queued.load(Ordering::Relaxed)
    }
    pub fn send(&self, f: impl Into<Bytes>) {
        if !self.overflow.load(Ordering::Relaxed) {
            self.send_frame(&Frame::new(f, &self.acct.global));
        }
    }
    /// Queue a shared frame. Past the socket's own bound, or past the relay-wide bound while this
    /// socket holds more than `floor`, the socket is closed instead (its task ends, its queue drops).
    pub fn send_frame(&self, fr: &Frame) {
        if self.overflow.load(Ordering::Relaxed) {
            return;
        }
        let cost = fr.f.len() + 64;
        let mine = self.acct.queued.fetch_add(cost, Ordering::Relaxed) + cost;
        let all = self.acct.global.load(Ordering::Relaxed);
        let f = if self.copy { Bytes::copy_from_slice(&fr.f) } else { fr.f.clone() };
        let q = Queued { f, cost, acct: self.acct.clone(), _tok: fr.tok.clone() };
        // Past the relay-wide bound plus an eighth, any socket that already had bytes queued is cut,
        // floor or not, so many sockets each under the floor cannot carry the relay past its bound.
        let hard = all > self.global_max.saturating_add(self.global_max / 8) && mine > cost;
        if mine > self.max || (all > self.global_max && (mine > self.floor || hard)) {
            drop(q);
            self.overflow.store(true, Ordering::Relaxed);
            self.kill.notify_one();
            return;
        }
        let _ = self.tx.send(Out::Frame(q));
    }
    pub fn send_sync(&self, p: SyncPlan) {
        if !self.overflow.load(Ordering::Relaxed) {
            let _ = self.tx.send(Out::Sync(Box::new(p)));
        }
    }
    /// The error frame is queued past every bound (one small frame), so a backlogged socket still
    /// learns why it is closed (ERROR 7 on revocation).
    pub fn close_with(&self, code: u16, epoch: u32, req: u32) {
        let fr = Frame::new(wire::error_frame(code, epoch, req), &self.acct.global);
        let cost = fr.f.len() + 64;
        self.acct.queued.fetch_add(cost, Ordering::Relaxed);
        let _ = self.tx.send(Out::Frame(Queued { f: fr.f.clone(), cost, acct: self.acct.clone(), _tok: fr.tok.clone() }));
        let _ = self.tx.send(Out::Close);
    }
}

pub struct Challenge {
    pub admin_pub: [u8; 32],
    pub body: Vec<u8>,
    pub cur_epoch: u32,
}

pub struct Authed {
    pub role: u8,
    pub is_agent: bool,
    pub cap_id: [u8; 16],
    pub subject_pub: [u8; 32],
    pub expires_at: u64,
    pub sync: SyncPlan,
}

#[derive(Clone)]
pub struct SyncCkpt {
    status: u8,
    header: Vec<u8>,
    sig: Vec<u8>,
    covers_seq: u64,
    covers_hash: [u8; 32],
}

/// A sync fixed by the actor (SPEC 5.6 step 4 at AUTH, 4.6 on SYNC_REQ) and written by the socket
/// task (stream_sync): `lead` frames, CAP_CERTS, the plan's data up to `to`, stamps, SYNC_DONE(to).
/// Plan 1: entries after `from`; 2: checkpoint, then entries after it; anything else: no data.
pub struct SyncPlan {
    epoch: u32,
    plan: u8,
    lead: Vec<Vec<u8>>,
    from: u64,
    from_hash: Option<[u8; 32]>,
    ckpt: Option<SyncCkpt>,
    to: u64,
    to_hash: [u8; 32],
    stamps: bool,
}

/// CAP_CERTS frames (5.19), at most 16,000 chains each.
/// `req` is the CAP_QUERY's request_id for a reply, 0 for a push (plain-9: a client never takes a
/// pushed list for its pending query's reply).
fn cap_cert_frames(chains: &[Vec<u8>], epoch: u32, req: u32, out: &mut Vec<Vec<u8>>) {
    for part in chains.chunks(16_000) {
        let mut b = (part.len() as u16).to_be_bytes().to_vec();
        for c in part {
            b.extend_from_slice(c);
        }
        out.push(wire::encode(ft::CAP_CERTS, epoch, req, &b));
    }
}

/// Bytes of entries read per sync chunk (one OP_BATCH frame, at most 512 entries).
const SYNC_CHUNK: usize = 1024 * 1024;

/// Write a sync through `emit` (blocking; run it off the runtime), one chunk in RAM at a time, each
/// chunk read on a pooled reader connection. CAP_CERTS for every cap with an entry in what follows
/// (the joiner's own included, 5.19) and, in plan 2, the checkpoint author's come before any data
/// (5.6 step 4). False when `emit` fails or the rows are no longer there (pruned under a long sync):
/// the socket then closes and the peer rejoins on a fresh plan.
pub fn stream_sync(sh: &Shared, room_id: &[u8; 32], p: &SyncPlan, emit: &mut dyn FnMut(Vec<u8>) -> bool) -> bool {
    let e = p.epoch;
    for f in &p.lead {
        if !emit(f.clone()) {
            return false;
        }
    }
    let (start, prev, rot) = match (p.plan, &p.ckpt) {
        (1, _) => (p.from, p.from_hash.unwrap_or(ZERO32), vec![]),
        (2, Some(c)) => match sh.with_reader(|db| store::epoch_entries_upto(db, room_id, c.covers_seq)) {
            Some(Ok(rot)) => (c.covers_seq, c.covers_hash, rot),
            _ => return false,
        },
        _ => (p.to, p.to_hash, vec![]),
    };
    let author = match (p.plan, &p.ckpt) {
        (2, Some(c)) => wire::parse_ckpt_header(&c.header).ok().map(|h| h.author_cap_id),
        _ => None,
    };
    let chains = sh.with_reader(|db| -> rusqlite::Result<Vec<Vec<u8>>> {
        let ids = if start < p.to { store::cap_ids_between(db, room_id, start, p.to)? } else { vec![] };
        let mut seen = HashSet::new();
        let mut chains = vec![];
        for id in author.into_iter().chain(rot.iter().filter_map(|e| e.cap_id())).chain(ids) {
            if seen.insert(id) {
                if let Some(c) = store::cap_chain(db, room_id, &id)? {
                    chains.push(c);
                }
            }
        }
        Ok(chains)
    });
    let Some(Ok(chains)) = chains else { return false };
    let mut out = vec![];
    cap_cert_frames(&chains, e, 0, &mut out);
    drop(chains);
    if let (2, Some(c)) = (p.plan, &p.ckpt) {
        let mut b = vec![c.status];
        b.extend_from_slice(&c.header);
        b.extend_from_slice(&c.sig);
        out.push(wire::encode(ft::SYNC_CHECKPOINT, e, 0, &b));
        if !rot.is_empty() {
            let mut body = (rot.len() as u32).to_be_bytes().to_vec();
            for r in &rot {
                r.encode_into(&mut body);
            }
            out.push(wire::encode(ft::OP_BATCH, e, 0, &body));
        }
    }
    for f in out {
        if !emit(f) {
            return false;
        }
    }
    let (mut cur, mut prev) = (start, prev);
    while cur < p.to {
        let Some(Ok(es)) = sh.with_reader(|db| store::entries_chunk(db, room_id, cur, prev, p.to, SYNC_CHUNK)) else { return false };
        if es.first().is_none_or(|x| x.seq != cur + 1) {
            return false;
        }
        let last = es.last().unwrap();
        (cur, prev) = (last.seq, last.chain_hash);
        let bodies = wire::op_batch_bodies(&es);
        drop(es);
        for b in bodies {
            if !emit(wire::encode(ft::OP_BATCH, e, 0, &b)) {
                return false;
            }
        }
    }
    if p.stamps {
        let mut after: Option<([u8; 16], [u8; 16], u8)> = None;
        loop {
            let Some(Ok(page)) = sh.with_reader(|db| store::stamps_after(db, room_id, after.as_ref(), 1024)) else { return false };
            let Some((k, _)) = page.last() else { break };
            after = Some(*k);
            let n = page.len();
            for (_, r) in page {
                if !emit(wire::encode(ft::STAMP_FANOUT, e, 0, &r)) {
                    return false;
                }
            }
            if n < 1024 {
                break;
            }
        }
    }
    let mut b = p.to.to_be_bytes().to_vec();
    b.extend_from_slice(&p.to_hash);
    emit(wire::encode(ft::SYNC_DONE, e, 0, &b))
}

pub enum Cmd {
    Challenge { nonce: [u8; 32], reply: oneshot::Sender<Challenge> },
    Auth { id: u64, sock: SockTx, chain: Vec<CapCert>, chain_bytes: Vec<u8>, last_seq: u64, last_hash: [u8; 32], reply: oneshot::Sender<Result<Authed, u16>> },
    Frame { id: u64, h: Header, body: Vec<u8>, done: oneshot::Sender<()> },
    Leave { id: u64 },
    Info { reply: oneshot::Sender<Info> },
    Reserve { bytes: u64, reply: oneshot::Sender<bool> },
    Release { bytes: u64 },
    Tick,
    /// Resident-room pressure (Shared::pressure_evict): evict now if no socket holds the room.
    Evict,
}

pub struct Info {
    pub admin_pub: [u8; 32],
    pub revoked: HashSet<[u8; 16]>,
    pub cur_epoch: u32,
}

struct Sock {
    tx: SockTx,
    role: u8,
    /// E-A2: leaf flags bit 1, and the leaf's issuer (admin_pub for an admin-issued agent).
    is_agent: bool,
    sponsor: [u8; 32],
    cap_id: [u8; 16],
    subject_pub: [u8; 32],
    chain_ids: Vec<[u8; 16]>,
    sent_caps: HashSet<[u8; 16]>,
}

struct PendingOp {
    entry: SeqEntry,
    op_id: [u8; 16],
    cap_id: [u8; 16],
    waiters: Vec<(u64, u32)>,
}

pub struct Room {
    sh: Arc<Shared>,
    gen: u64,
    room_id: [u8; 32],
    tag: String,
    admin_pub: [u8; 32],
    cur_epoch: u32,
    head_seq: u64,
    head_hash: [u8; 32],
    last_record_hash: [u8; 32],
    active: Option<store::CkptRow>,
    verified: Option<store::CkptRow>,
    revoked: HashSet<[u8; 16]>,
    socks: HashMap<u64, Sock>,
    device_tags: HashSet<[u8; 16]>,
    file_tags: HashSet<[u8; 16]>,
    storage: u64,
    pruned_upto: u64,
    /// seq of the newest EPOCH_ROTATE carrying TRIM (4.6); SYNC_REQ before it is ERROR 10.
    trim_seq: u64,
    /// cap_id to chain bytes, as stored in `caps` (no SQLite read per fan-out recipient).
    chains: HashMap<[u8; 16], Vec<u8>>,
    next_conn: u32,
    /// cap_ids already written to `caps` by this actor (saves a write per reconnect).
    known_caps: HashSet<[u8; 16]>,
    /// tag32 (SHA-256("obmp-peer-v1" || cap_id)[..4]) -> the first cap in `caps` with it (2.5.1).
    cap_tags: HashMap<[u8; 4], [u8; 16]>,
    /// AINV-06 rate tiers (5.5 L6), shared by every socket of one cap, of one agent sponsor, of the room.
    cap_buckets: HashMap<[u8; 16], (Bucket, Bucket)>,
    sponsor_buckets: HashMap<[u8; 32], Bucket>,
    room_bucket: Bucket,
    agent_room_bucket: Bucket,
    /// Accepted ops not yet committed. Their seqs chain past head_seq, but nothing exposes them
    /// before the batch commit returns; OP_ACK and fan-out happen only in flush_pending.
    pending_ops: Vec<PendingOp>,
    pending_bytes: u64,
    flush_at: Option<tokio::time::Instant>,
}

pub fn tag(room_id: &[u8]) -> String {
    hex::encode(&room_id[..4])
}

impl Room {
    pub fn load(sh: Arc<Shared>, room_id: [u8; 32], gen: u64) -> rusqlite::Result<Option<Room>> {
        // AINV-06: every room actor writes through the one writer connection (Shared::db).
        let sh2 = sh.clone();
        let db = sh2.db.lock().unwrap();
        let Some(row) = store::room(&db, &room_id)? else { return Ok(None) };
        let revoked = store::revoked(&db, &room_id)?.into_iter().collect();
        let last_record_hash: [u8; 32] = db
            .query_row("SELECT entry FROM log WHERE room_id=?1 AND entry_type=80 ORDER BY seq DESC LIMIT 1", [&room_id[..]], |r| r.get::<_, Vec<u8>>(0))
            .map(|e| wire::sha256(&[&e]))
            .unwrap_or(ZERO32);
        let mut device_tags = HashSet::new();
        let mut file_tags = HashSet::new();
        {
            let mut st = db.prepare("SELECT device_tag, file_tag FROM stamps WHERE room_id=?1")?;
            let rows = st.query_map([&room_id[..]], |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?)))?;
            for r in rows {
                let (d, f) = r?;
                device_tags.insert(wire::a16(&d));
                file_tags.insert(wire::a16(&f));
            }
        }
        let log_bytes: i64 = db.query_row("SELECT COALESCE(SUM(length(entry)),0) FROM log WHERE room_id=?1", [&room_id[..]], |r| r.get(0))?;
        let blob_bytes: i64 = db.query_row("SELECT COALESCE(SUM(size),0) FROM blobs WHERE room_id=?1", [&room_id[..]], |r| r.get(0))?;
        let ck_bytes: u64 = std::fs::read_dir(sh.ckpt_dir(&room_id)).map(|d| d.filter_map(|e| e.ok()?.metadata().ok()).map(|m| m.len()).sum()).unwrap_or(0);
        drop(db);
        let lim = sh.limits.clone();
        let mut r = Room {
            tag: tag(&room_id),
            sh,
            gen,
            room_id,
            admin_pub: row.admin_pub,
            cur_epoch: row.cur_epoch,
            head_seq: row.head_seq,
            head_hash: row.head_hash,
            last_record_hash,
            active: None,
            verified: None,
            revoked,
            socks: HashMap::new(),
            device_tags,
            file_tags,
            storage: log_bytes as u64 + blob_bytes as u64 + ck_bytes,
            pruned_upto: 0,
            trim_seq: 0,
            chains: HashMap::new(),
            next_conn: 1,
            known_caps: HashSet::new(),
            cap_tags: HashMap::new(),
            cap_buckets: HashMap::new(),
            sponsor_buckets: HashMap::new(),
            room_bucket: Bucket::new(lim.room_op_rate, lim.room_op_burst),
            agent_room_bucket: Bucket::new(lim.agent_room_rate, lim.agent_room_burst),
            pending_ops: Vec::new(),
            pending_bytes: 0,
            flush_at: None,
        };
        r.active = match row.active_ckpt {
            Some(id) => store::ckpt(&r.sh.db.lock().unwrap(), &room_id, &id)?,
            None => None,
        };
        r.recompute_verified();
        for (c, _) in store::all_caps(&r.sh.db.lock().unwrap(), &room_id)? {
            r.known_caps.insert(c);
            r.cap_tags.entry(tag32(&c)).or_insert(c);
        }
        // Pruning deletes every non-0x50 row up to a covers_seq and nothing above it, so the newest
        // missing seq is where it stopped; a VERIFIED covers_seq above that with no op rows between
        // (only retained 0x50 rows) was pruned too.
        let gap = store::newest_missing_seq(&r.sh.db.lock().unwrap(), &room_id, r.head_seq)?;
        r.pruned_upto = gap;
        if let Some(v) = r.verified.as_ref() {
            if gap > 0 && v.covers_seq > gap && store::op_rows_between(&r.sh.db.lock().unwrap(), &room_id, gap, v.covers_seq)? == 0 {
                r.pruned_upto = v.covers_seq;
            }
        }
        for e in store::epoch_entries_upto(&r.sh.db.lock().unwrap(), &room_id, u64::MAX >> 1)? {
            if wire::parse_epoch_record(&e.entry).is_ok_and(|x| x.trim) {
                r.trim_seq = e.seq;
            }
        }
        Ok(Some(r))
    }

    fn recompute_verified(&mut self) {
        let mut cur = self.active.as_ref().map(|c| c.id);
        self.verified = None;
        while let Some(id) = cur {
            match store::ckpt(&self.sh.db.lock().unwrap(), &self.room_id, &id).ok().flatten() {
                Some(c) if c.status == 2 => {
                    self.verified = Some(c);
                    return;
                }
                Some(c) if c.prev != ZERO16 => cur = Some(c.prev),
                _ => return,
            }
        }
    }

    /// Commands are served in arrival order, except that queued joins (Auth, which reads the log for
    /// the sync plan) wait behind queued frames: a flood of reconnecting sockets then delays an
    /// authenticated peer's op by at most one join. Per-socket order holds, since a socket sends
    /// frames only after its own Auth is answered.
    ///
    /// The first maintenance tick fires at once, so a (re)loaded room prunes and collects uploads.
    /// An actor with no socket and no command for `room_idle_ms` is evicted (Shared::try_evict); the
    /// commands still queued are served first.
    pub async fn run(mut self, mut rx: mpsc::UnboundedReceiver<Cmd>) {
        use std::time::Duration;
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        let idle = Duration::from_millis(self.sh.limits.room_idle_ms);
        let mut idle_check = tokio::time::interval((idle / 4).clamp(Duration::from_millis(10), Duration::from_secs(15)));
        idle_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last = tokio::time::Instant::now();
        let mut joins: std::collections::VecDeque<Cmd> = std::collections::VecDeque::new();
        // AINV-06 people's reserve: agents' frames wait here while any other command is ready, so a
        // person's op never queues behind a sponsor's agents' appends.
        let mut agentq: std::collections::VecDeque<Cmd> = std::collections::VecDeque::new();
        let reserve = !self.sh.limits.mutant("noHumanReserve");
        let maint_every = Duration::from_secs(60);
        let mut next_maint = tokio::time::Instant::now() + maint_every;
        let mut busy_run = 0u32;
        loop {
            if self.flush_at.is_some_and(|d| tokio::time::Instant::now() >= d) {
                self.flush_pending();
            }
            // try_recv spends no coop budget: a long busy run yields now and then to the worker's other tasks.
            busy_run += 1;
            if busy_run % 64 == 0 {
                tokio::task::yield_now().await;
            }
            let mut got = None;
            loop {
                match rx.try_recv() {
                    Ok(c) if reserve && matches!(&c, Cmd::Frame { id, .. } if self.socks.get(id).is_some_and(|s| s.is_agent)) => agentq.push_back(c),
                    Ok(c) => {
                        got = Some(c);
                        break;
                    }
                    Err(_) => break,
                }
            }
            let (c, deferred) = if let Some(c) = got {
                (c, false)
            } else if !joins.is_empty() || !agentq.is_empty() {
                // Busy: the select below (and its ticks) is not reached, so maintenance runs here.
                if tokio::time::Instant::now() >= next_maint {
                    next_maint = tokio::time::Instant::now() + maint_every;
                    self.maintain();
                }
                match joins.pop_front() {
                    Some(j) => (j, true),
                    None => (agentq.pop_front().unwrap(), false),
                }
            } else {
                let flush_time = self.flush_at.unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(3600));
                let flush_sleep = tokio::time::sleep_until(flush_time);
                tokio::pin!(flush_sleep);
                tokio::select! {
                    _ = &mut flush_sleep => {
                        self.flush_pending();
                        continue;
                    }
                    c = rx.recv() => match c {
                        Some(c) => (c, false),
                        None => return,
                    },
                    _ = tick.tick() => {
                        next_maint = tokio::time::Instant::now() + maint_every;
                        self.maintain();
                        continue;
                    }
                    _ = idle_check.tick() => {
                        if self.socks.is_empty() && last.elapsed() >= idle {
                            self.flush_pending();
                            self.maintain();
                            if self.sh.clone().try_evict(&self.room_id, self.gen, &mut rx) {
                                while let Ok(c) = rx.try_recv() {
                                    self.handle(c);
                                }
                                tracing::debug!(room = %self.tag, "room evicted");
                                return;
                            }
                        }
                        continue;
                    }
                }
            };
            last = tokio::time::Instant::now();
            match c {
                Cmd::Evict => {
                    self.flush_pending();
                    if self.socks.is_empty() && joins.is_empty() && agentq.is_empty() && self.sh.clone().try_evict(&self.room_id, self.gen, &mut rx) {
                        while let Ok(c) = rx.try_recv() {
                            self.handle(c);
                        }
                        return;
                    }
                }
                Cmd::Auth { .. } if !deferred && (!joins.is_empty() || !rx.is_empty() || !agentq.is_empty()) => joins.push_back(c),
                c => self.handle(c),
            }
        }
    }

    fn now(&self) -> u64 {
        self.sh.clock.now_ms()
    }

    fn handle(&mut self, c: Cmd) {
        match c {
            Cmd::Challenge { nonce, reply } => {
                let (ck_id, ck_seq) = self.active.as_ref().map(|c| (c.id, c.covers_seq)).unwrap_or((ZERO16, 0));
                let mut b = Vec::with_capacity(132);
                b.extend_from_slice(&nonce);
                b.extend_from_slice(&self.cur_epoch.to_be_bytes());
                b.extend_from_slice(&self.head_seq.to_be_bytes());
                b.extend_from_slice(&self.head_hash);
                b.extend_from_slice(&ck_id);
                b.extend_from_slice(&ck_seq.to_be_bytes());
                b.extend_from_slice(&self.admin_pub);
                let _ = reply.send(Challenge { admin_pub: self.admin_pub, body: b, cur_epoch: self.cur_epoch });
            }
            Cmd::Auth { id, sock, chain, chain_bytes, last_seq, last_hash, reply } => {
                let r = self.auth(id, sock, chain, chain_bytes, last_seq, last_hash);
                let _ = reply.send(r);
            }
            Cmd::Frame { id, h, body, done } => {
                self.frame(id, h, &body);
                let _ = done.send(());
            }
            Cmd::Leave { id } => {
                if let Some(s) = self.socks.remove(&id) {
                    self.peer_gone(&s.cap_id);
                }
            }
            Cmd::Info { reply } => {
                let _ = reply.send(Info { admin_pub: self.admin_pub, revoked: self.revoked.clone(), cur_epoch: self.cur_epoch });
            }
            Cmd::Reserve { bytes, reply } => {
                let ok = self.storage + bytes <= self.sh.limits.room_storage_max && self.sh.storage_take(bytes);
                if ok {
                    self.storage += bytes;
                }
                let _ = reply.send(ok);
            }
            Cmd::Release { bytes } => {
                self.storage = self.storage.saturating_sub(bytes);
                self.sh.storage_give(bytes);
            }
            Cmd::Tick => self.maintain(),
            Cmd::Evict => {}
        }
    }

    fn chain_at(&self, seq: u64) -> Option<[u8; 32]> {
        if let Ok(Some(h)) = store::chain_at(&self.sh.db.lock().unwrap(), &self.room_id, seq) {
            return Some(h);
        }
        for c in [&self.active, &self.verified].into_iter().flatten() {
            if c.covers_seq == seq {
                return wire::parse_ckpt_header(&c.header).ok().map(|h| h.covers_chain_hash);
            }
        }
        // A pruned anchor named by an older checkpoint (design-gate C18, round 2).
        store::ckpt_covers_hash(&self.sh.db.lock().unwrap(), &self.room_id, seq).ok().flatten().and_then(|h| wire::parse_ckpt_header(&h).ok()).map(|h| h.covers_chain_hash)
    }

    /// Revocation, expiry and min_epoch validity of every cert in a chain. AUTH uses the error
    /// code directly; cross-member re-uploads use the same decision and map it to capability denied.
    fn check_chain_current(&self, chain: &[CapCert]) -> Result<(), u16> {
        let leaf = &chain[0];
        // NEG-21: a sponsored agent whose sponsor is revoked has no valid chain (2); its own revocation is 7.
        let sponsored = chain.len() == 2 && chain[1].role != 4;
        if sponsored && self.revoked.contains(&chain[1].cap_id) && !self.revoked.contains(&leaf.cap_id) {
            return Err(err::AUTH_FAILED);
        }
        if chain.iter().any(|c| self.revoked.contains(&c.cap_id)) {
            return Err(err::REVOKED);
        }
        let now_s = self.now() / 1000;
        // B13 for every cert of the chain (an expired or not-yet-valid ADMIN intermediate voids the leaf).
        if chain.iter().any(|c| (c.expires_at != 0 && now_s >= c.expires_at) || c.min_epoch > self.cur_epoch) {
            return Err(err::AUTH_FAILED);
        }
        Ok(())
    }

    fn auth(&mut self, id: u64, sock: SockTx, chain: Vec<CapCert>, chain_bytes: Vec<u8>, last_seq: u64, last_hash: [u8; 32]) -> Result<Authed, u16> {
        self.check_chain_current(&chain)?;
        let leaf = &chain[0];
        let sponsored = chain.len() == 2 && chain[1].role != 4;
        if self.socks.len() >= self.sh.limits.sockets_per_room {
            return Err(err::QUOTA_EXCEEDED);
        }
        // NEG-23: the first chain stored for a cap_id is the only one it joins with, except an ADMIN's renewal of a
        // claimed Edit link (P0-5), which replaces it.
        let renewal = match self.chain_for(&leaf.cap_id) {
            Some(c) if c[..] != chain_bytes[..] => {
                if !sig::renews(c, &chain_bytes) {
                    return Err(err::AUTH_FAILED);
                }
                true
            }
            _ => false,
        };
        let leaf = &chain[0];
        let is_agent = leaf.flags & 2 != 0;
        let sponsor = if chain.len() == 1 { self.admin_pub } else { leaf.issuer_pub };
        // E-A2: at most agent_sockets_per_sponsor live agent sockets per sponsor.
        if is_agent && self.socks.values().filter(|s| s.is_agent && s.sponsor == sponsor).count() >= self.sh.limits.agent_sockets_per_sponsor {
            return Err(err::QUOTA_EXCEEDED);
        }
        // 2.5.1: a sponsored leaf whose peer tag equals a different cap's is refused (its tag would
        // stand for two peers in every client's peer_id map).
        if sponsored && self.cap_tags.get(&tag32(&leaf.cap_id)).is_some_and(|c| *c != leaf.cap_id) {
            return Err(err::AUTH_FAILED);
        }
        self.cap_tags.entry(tag32(&leaf.cap_id)).or_insert(leaf.cap_id);
        if self.known_caps.insert(leaf.cap_id) {
            let _ = store::put_cap(&self.sh.db.lock().unwrap(), &self.room_id, &leaf.cap_id, &chain_bytes, self.head_seq + 1, is_agent, &sponsor);
        }
        if renewal {
            let _ = store::renew_cap(&self.sh.db.lock().unwrap(), &self.room_id, &leaf.cap_id, &chain_bytes);
            self.chains.insert(leaf.cap_id, chain_bytes.clone());
        }
        if !self.chains.contains_key(&leaf.cap_id) {
            if let Ok(Some(c)) = store::cap_chain(&self.sh.db.lock().unwrap(), &self.room_id, &leaf.cap_id) {
                self.chains.insert(leaf.cap_id, c);
            }
        }
        let conn_id = self.next_conn;
        self.next_conn = self.next_conn.wrapping_add(1);
        let s = Sock {
            tx: sock,
            role: leaf.role,
            is_agent,
            sponsor,
            cap_id: leaf.cap_id,
            subject_pub: leaf.subject_pub,
            chain_ids: chain.iter().map(|c| c.cap_id).collect(),
            sent_caps: HashSet::new(),
        };
        // Plan (5.6 step 4).
        let rollback = last_seq > self.head_seq || self.chain_at(last_seq).is_some_and(|h| h != last_hash);
        let plan: u8 = if rollback {
            3
        } else if self.verified.as_ref().is_some_and(|v| last_seq < v.covers_seq) {
            2
        } else {
            1
        };
        let mut ok = conn_id.to_be_bytes().to_vec();
        ok.push(leaf.role);
        ok.push(plan);
        // The sync itself is read and written by the socket's own task (sync_frames) from this
        // snapshot, so a flood of joins does not hold up sequencing; frames the actor queues for
        // this socket meanwhile wait in its queue until the sync is written.
        let ckpt = if plan == 2 { self.sync_ckpt() } else { None };
        let sync = SyncPlan {
            epoch: self.cur_epoch,
            plan,
            lead: vec![wire::encode(ft::AUTH_OK, self.cur_epoch, 0, &ok)],
            stamps: plan != 3,
            from: last_seq,
            from_hash: if plan == 1 { self.chain_at(last_seq) } else { None },
            ckpt,
            to: self.head_seq,
            to_hash: self.head_hash,
        };
        let expires_at = chain.iter().map(|c| c.expires_at).filter(|e| *e != 0).min().unwrap_or(0);
        let a = Authed { role: s.role, is_agent, cap_id: s.cap_id, subject_pub: s.subject_pub, expires_at, sync };
        tracing::info!(room = %self.tag, conn = conn_id, role = a.role, plan, "auth ok");
        self.socks.insert(id, s);
        Ok(a)
    }

    fn sync_ckpt(&self) -> Option<SyncCkpt> {
        let v = self.verified.as_ref()?;
        let h = wire::parse_ckpt_header(&v.header).ok()?;
        Some(SyncCkpt { status: v.status, header: v.header.clone(), sig: v.sig.clone(), covers_seq: v.covers_seq, covers_hash: h.covers_chain_hash })
    }

    fn chain_for(&mut self, id: &[u8; 16]) -> Option<&Vec<u8>> {
        if !self.chains.contains_key(id) {
            let c = store::cap_chain(&self.sh.db.lock().unwrap(), &self.room_id, id).ok().flatten()?;
            self.chains.insert(*id, c);
        }
        self.chains.get(id)
    }

    fn send_cap_certs(&self, s: &Sock, chains: &[Vec<u8>], req: u32) {
        let mut out = vec![];
        cap_cert_frames(chains, self.cur_epoch, req, &mut out);
        for f in out {
            s.tx.send(f);
        }
    }

    fn fanout_entry(&mut self, e: &SeqEntry, except: Option<u64>) {
        let mut body = Vec::with_capacity(e.encoded_len());
        e.encode_into(&mut body);
        let hdr_epoch = if e.entry_type == ft::EPOCH_ROTATE { e.epoch } else { self.cur_epoch };
        let frame = Frame::new(wire::encode(ft::OP_FANOUT, hdr_epoch, 0, &body), &self.sh.outbound);
        drop(body);
        let cap = e.cap_id();
        let mut cc: Option<Frame> = None;
        let ids: Vec<u64> = self.socks.keys().copied().filter(|k| Some(*k) != except).collect();
        for k in ids {
            if let Some(c) = cap {
                self.send_cap_once(k, &c, &mut cc);
            }
            self.socks[&k].tx.send_frame(&frame);
        }
    }

    /// CAP_CERTS for `c` to socket `k` unless it already has it; `cc` caches the encoded frame.
    fn send_cap_once(&mut self, k: u64, c: &[u8; 16], cc: &mut Option<Frame>) {
        if self.socks[&k].sent_caps.contains(c) {
            return;
        }
        if cc.is_none() {
            let (epoch, global) = (self.cur_epoch, self.sh.outbound.clone());
            *cc = self.chain_for(c).map(|ch| {
                let mut out = vec![];
                cap_cert_frames(std::slice::from_ref(ch), epoch, 0, &mut out);
                Frame::new(out.remove(0), &global)
            });
        }
        let s = self.socks.get_mut(&k).unwrap();
        s.sent_caps.insert(*c);
        if let Some(f) = cc {
            s.tx.send_frame(f);
        }
    }

    fn broadcast(&self, frame: Vec<u8>, except: Option<u64>) {
        let frame = Frame::new(frame, &self.sh.outbound);
        for (k, s) in &self.socks {
            if Some(*k) != except {
                s.tx.send_frame(&frame);
            }
        }
    }

    fn reply_err(&self, id: u64, code: u16, req: u32) {
        if let Some(s) = self.socks.get(&id) {
            if err::closes(code) {
                s.tx.close_with(code, self.cur_epoch, req);
            } else {
                s.tx.send(wire::error_frame(code, self.cur_epoch, req));
            }
        }
    }

    /// PEER_GONE (0.2.4): once no authenticated socket of `cap` is left, every other socket is told,
    /// so presence of a crashed peer goes without waiting for its ttl. Only authenticated sockets are
    /// in `socks`, so nothing reaches a socket before AUTH_OK.
    fn peer_gone(&self, cap: &[u8; 16]) {
        if self.socks.values().any(|s| &s.cap_id == cap) {
            return;
        }
        let f = Frame::new(wire::encode(ft::PEER_GONE, self.cur_epoch, 0, cap), &self.sh.outbound);
        for s in self.socks.values() {
            s.tx.send_frame(&f);
        }
    }

    fn frame(&mut self, id: u64, h: Header, body: &[u8]) {
        let Some(s) = self.socks.get(&id) else { return };
        let (role, cap_id, subject_pub, is_agent) = (s.role, s.cap_id, s.subject_pub, s.is_agent);
        // E-A3: an agent key never commits, attests or disputes a checkpoint (its attest is never counted).
        if is_agent && matches!(h.ftype, ft::CHECKPOINT_COMMIT | ft::CHECKPOINT_ATTEST | ft::CHECKPOINT_DISPUTE) && !self.sh.limits.mutant("agentCheckpointQuorum") {
            return self.reply_err(id, err::WS_CAPABILITY_DENIED, h.request_id);
        }
        let res = match h.ftype {
            ft::OP_DELTA | ft::OP_COMMENT => self.op(id, &h, body),
            ft::EPHEMERAL => {
                // Stale epoch or foreign cap_id: dropped silently (B9, B5). Never logged or persisted.
                if h.epoch == self.cur_epoch && body[..16] == cap_id {
                    let f = Frame::new(wire::encode(ft::EPHEMERAL, self.cur_epoch, 0, body), &self.sh.outbound);
                    for (k, s) in &self.socks {
                        if *k != id && s.tx.queued() < self.sh.limits.ephemeral_backpressure {
                            s.tx.send_frame(&f);
                        }
                    }
                }
                Ok(())
            }
            ft::SYNC_REQ => {
                let since = wire::be64(body);
                if since < self.trim_seq {
                    return self.reply_err(id, err::ANCHOR_PRUNED, h.request_id);
                }
                // A hash the relay never issued at `since` (or a seq past the head): no data, as
                // plan 3 at AUTH (5.6); the client sees SYNC_DONE's head and judges the rollback.
                let known = if since == 0 { Some(ZERO32) } else { self.chain_at(since) };
                // No hash known at `since` at or above the prune point: never invent one, treat it as foreign.
                let foreign = since > self.head_seq || known.map_or(since >= self.pruned_upto, |k| k[..] != body[8..40]);
                let mut p = SyncPlan { epoch: self.cur_epoch, plan: 3, lead: vec![], from: since, from_hash: None, ckpt: None, to: self.head_seq, to_hash: self.head_hash, stamps: false };
                if since < self.head_seq && !foreign {
                    let pruned = since < self.pruned_upto;
                    if pruned && self.verified.is_some() {
                        p.plan = 2;
                        p.ckpt = self.sync_ckpt();
                    } else if pruned {
                        p.lead.push(wire::error_frame(err::ANCHOR_PRUNED, self.cur_epoch, h.request_id));
                    } else {
                        p.plan = 1;
                        p.from_hash = self.chain_at(since);
                    }
                }
                self.socks[&id].tx.send_sync(p);
                Ok(())
            }
            ft::CAP_QUERY => self.cap_query(id, body, h.request_id),
            ft::STAMP_PUT => self.stamp(id, &h, body, role),
            ft::CHECKPOINT_COMMIT => self.ckpt_commit(id, &h, body, role, cap_id, subject_pub),
            ft::CHECKPOINT_ATTEST | ft::CHECKPOINT_DISPUTE => self.attest(&h, body, role, cap_id, subject_pub),
            ft::EPOCH_ROTATE => {
                self.flush_pending();
                self.rotate(id, &h, body, role)
            }
            _ => Err(err::BAD_FRAME),
        };
        if let Err(code) = res {
            self.reply_err(id, code, h.request_id);
        }
    }

    fn op(&mut self, id: u64, h: &Header, body: &[u8]) -> Result<(), u16> {
        // Role and rate were checked by the socket task. Same-cap ops had their signature verified
        // there; a re-uploaded op carrying another member's cap is validated here against the
        // author's stored chain (P0-3 tail recovery).
        if h.epoch != self.cur_epoch {
            return Err(err::EPOCH_STALE);
        }
        let op_id = wire::a16(body);
        let cap_id = wire::a16(&body[16..]);
        let sender_cap = match self.socks.get(&id) {
            Some(s) => s.cap_id,
            None => return Err(err::AUTH_FAILED),
        };
        if cap_id != sender_cap {
            let need = if h.ftype == ft::OP_DELTA { 3 } else { 2 };
            let parsed = wire::parse_client_op(body)?;
            let chain = match self.chain_for(&cap_id).cloned() {
                Some(c) => c,
                None => return Err(err::WS_CAPABILITY_DENIED),
            };
            let mut r = wire::Rd::new(&chain);
            let certs = wire::parse_chain(&mut r)?;
            let leaf = certs.first().ok_or(err::WS_CAPABILITY_DENIED)?;
            if leaf.cap_id != cap_id || leaf.role < need {
                return Err(err::WS_CAPABILITY_DENIED);
            }
            self.check_chain_current(&certs).map_err(|_| err::WS_CAPABILITY_DENIED)?;
            if !sig::verify(&leaf.subject_pub, &parsed.sig_msg(h.ftype, &self.room_id, h.epoch), &parsed.sig) {
                return Err(err::AUTH_FAILED);
            }
        }
        // Rate tiers before the dedupe read, so a flood past its budget costs no SQLite work (a refused
        // retry of an op already sequenced is retried later and then answered by the dedupe). The
        // sender's cap is charged, so carrying another member's op never spends the author's budget.
        if !self.take_rate(id, &sender_cap, body.len()) {
            return Err(err::RATE_LIMITED);
        }
        if let Ok(Some((seq, ch))) = store::op_ack_for(&self.sh.db.lock().unwrap(), &self.room_id, &op_id) {
            self.ack(id, &op_id, seq, &ch, h.request_id);
            return Ok(());
        }
        if let Some(p) = self.pending_ops.iter_mut().find(|p| p.op_id == op_id) {
            p.waiters.push((id, h.request_id));
            return Ok(());
        }
        if self.storage + self.pending_bytes + body.len() as u64 > self.sh.limits.room_storage_max || !self.sh.storage_take(body.len() as u64) {
            return Err(err::QUOTA_EXCEEDED);
        }
        let (seq, prev) = match self.pending_ops.last() {
            Some(p) => (p.entry.seq + 1, p.entry.chain_hash),
            None => (self.head_seq + 1, self.head_hash),
        };
        let ch = wire::chain_hash(&prev, seq, h.epoch, h.ftype, body);
        let e = SeqEntry { seq, prev_chain_hash: prev, chain_hash: ch, ts_ms: self.now(), entry_type: h.ftype, epoch: h.epoch, entry: body.to_vec() };
        self.pending_bytes += body.len() as u64;
        self.pending_ops.push(PendingOp { entry: e, op_id, cap_id, waiters: vec![(id, h.request_id)] });
        if self.pending_ops.len() >= 64 {
            self.flush_pending();
        } else if self.flush_at.is_none() {
            // P0-3: ops landing in a short window share one transaction and one FULL fsync.
            self.flush_at = Some(tokio::time::Instant::now() + std::time::Duration::from_millis(3));
        }
        Ok(())
    }

    /// Commit the collected op batch, then acknowledge and fan out every row. Until this point the
    /// rows exist only in this actor's memory, so a crash can never produce an ack for a missing row.
    fn flush_pending(&mut self) {
        self.flush_at = None;
        if self.pending_ops.is_empty() {
            return;
        }
        let ops = std::mem::take(&mut self.pending_ops);
        let rows: Vec<_> = ops.iter().map(|p| store::OpAppend { entry: &p.entry, op_id: &p.op_id, cap_id: &p.cap_id }).collect();
        if let Err(x) = store::append_ops(&mut self.sh.db.lock().unwrap(), &self.room_id, &rows) {
            tracing::error!(room = %self.tag, "batch append failed: {x}");
            let bytes: u64 = ops.iter().map(|p| p.entry.entry.len() as u64).sum();
            self.pending_bytes = self.pending_bytes.saturating_sub(bytes);
            self.sh.storage_give(bytes);
            for p in &ops {
                for (sock, req) in &p.waiters {
                    self.reply_err(*sock, err::QUOTA_EXCEEDED, *req);
                }
            }
            return;
        }
        for p in ops {
            let len = p.entry.entry.len() as u64;
            self.pending_bytes = self.pending_bytes.saturating_sub(len);
            self.head_seq = p.entry.seq;
            self.head_hash = p.entry.chain_hash;
            self.storage += len;
            for (sock, req) in &p.waiters {
                self.ack(*sock, &p.op_id, p.entry.seq, &p.entry.chain_hash, *req);
            }
            let except = p.waiters.first().map(|(sock, _)| *sock);
            self.fanout_entry(&p.entry, except);
        }
    }

    /// AINV-06 tiers past the per-socket bucket (ws.rs): per cap 120/s, per agent sponsor 120/s, 2 MiB/s
    /// of op bytes per agent cap, per room 300/s (burst 600) for everyone. People's reserve (5.5 L6):
    /// agents take at most agent_room_rate, and only while the room bucket holds more than
    /// PEOPLE_RESERVE tokens, so a flood of agents leaves people their share. Every tier is checked
    /// before any is charged, so a refused op costs nothing.
    fn take_rate(&mut self, id: u64, cap_id: &[u8; 16], len: usize) -> bool {
        const PEOPLE_RESERVE: f64 = 60.0;
        let lim = &self.sh.limits;
        if lim.mutant("perSocketBucketOnly") {
            return true;
        }
        let Some(s) = self.socks.get(&id) else { return false };
        let (is_agent, sponsor) = (s.is_agent, s.sponsor);
        let (cb, bb) = self.cap_buckets.entry(*cap_id).or_insert_with(|| (Bucket::new(lim.cap_op_rate, lim.cap_op_burst), Bucket::new(lim.agent_bytes_rate, 2.0 * lim.agent_bytes_rate)));
        let mut sb = if is_agent { Some(self.sponsor_buckets.entry(sponsor).or_insert_with(|| Bucket::new(lim.sponsor_op_rate, lim.sponsor_op_burst))) } else { None };
        let reserve = is_agent && !lim.mutant("noHumanReserve");
        let room_need = if reserve { 1.0 + PEOPLE_RESERVE } else { 1.0 };
        let ok = cb.has(1.0)
            && (!is_agent || bb.has(len as f64))
            && sb.as_mut().is_none_or(|b| b.has(1.0))
            && self.room_bucket.has(room_need)
            && (!reserve || self.agent_room_bucket.has(1.0));
        if !ok {
            return false;
        }
        cb.take_n(1.0);
        if is_agent {
            bb.take_n(len as f64);
        }
        if let Some(b) = sb {
            b.take_n(1.0);
        }
        self.room_bucket.take_n(1.0);
        if reserve {
            self.agent_room_bucket.take_n(1.0);
        }
        true
    }

    fn ack(&self, id: u64, op_id: &[u8; 16], seq: u64, ch: &[u8; 32], req: u32) {
        if let Some(s) = self.socks.get(&id) {
            let mut b = op_id.to_vec();
            b.extend_from_slice(&seq.to_be_bytes());
            b.extend_from_slice(ch);
            s.tx.send(wire::encode(ft::OP_ACK, self.cur_epoch, req, &b));
        }
    }

    fn cap_query(&mut self, id: u64, body: &[u8], req: u32) -> Result<(), u16> {
        if body.len() < 2 {
            return Err(err::BAD_FRAME);
        }
        let n = wire::be16(body) as usize;
        if body.len() != 2 + 16 * n || n > 2000 {
            return Err(err::BAD_FRAME);
        }
        let mut chains = Vec::new();
        let mut ids = Vec::new();
        if n == 0 {
            for (cid, chain) in store::all_caps(&self.sh.db.lock().unwrap(), &self.room_id).unwrap_or_default() {
                let mut r = wire::Rd::new(&chain);
                let ok = wire::parse_chain(&mut r).map(|cs| cs.iter().all(|c| !self.revoked.contains(&c.cap_id))).unwrap_or(false);
                if ok {
                    chains.push(chain);
                    ids.push(cid);
                }
            }
        } else {
            for i in 0..n {
                let cid = wire::a16(&body[2 + 16 * i..]);
                if let Ok(Some(c)) = store::cap_chain(&self.sh.db.lock().unwrap(), &self.room_id, &cid) {
                    chains.push(c);
                    ids.push(cid);
                }
            }
        }
        let s = self.socks.get_mut(&id).unwrap();
        s.sent_caps.extend(ids);
        let s = self.socks.get(&id).unwrap();
        self.send_cap_certs(s, &chains, req);
        Ok(())
    }

    fn stamp(&mut self, id: u64, h: &Header, body: &[u8], role: u8) -> Result<(), u16> {
        if role < 3 {
            return Err(err::WS_CAPABILITY_DENIED);
        }
        if h.epoch != self.cur_epoch {
            return Err(err::EPOCH_STALE);
        }
        let st = wire::parse_stamp(body)?;
        let lim = &self.sh.limits;
        if (!self.device_tags.contains(&st.device_tag) && self.device_tags.len() >= lim.stamp_device_tags) || (!self.file_tags.contains(&st.file_tag) && self.file_tags.len() >= lim.stamp_file_tags) {
            return Err(err::QUOTA_EXCEEDED);
        }
        self.sh
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO stamps(room_id, device_tag, file_tag, slot, record) VALUES (?1,?2,?3,?4,?5)",
                rusqlite::params![&self.room_id[..], &st.device_tag[..], &st.file_tag[..], st.slot as i64, body],
            )
            .map_err(|_| err::QUOTA_EXCEEDED)?;
        self.device_tags.insert(st.device_tag);
        self.file_tags.insert(st.file_tag);
        self.broadcast(wire::encode(ft::STAMP_FANOUT, self.cur_epoch, 0, body), Some(id));
        Ok(())
    }

    fn status_frame(&self, id: &[u8; 16], status: u8) -> Vec<u8> {
        let mut b = id.to_vec();
        b.push(status);
        wire::encode(ft::CHECKPOINT_STATUS, self.cur_epoch, 0, &b)
    }

    fn ckpt_commit(&mut self, id: u64, h: &Header, body: &[u8], role: u8, cap_id: [u8; 16], subject_pub: [u8; 32]) -> Result<(), u16> {
        if role < 3 {
            return Err(err::WS_CAPABILITY_DENIED);
        }
        if h.epoch != self.cur_epoch {
            return Err(err::EPOCH_STALE);
        }
        let hd = wire::parse_ckpt_header(&body[..213])?;
        if hd.room_id != self.room_id || hd.epoch != h.epoch {
            return Err(err::BAD_FRAME);
        }
        if hd.author_cap_id != cap_id {
            return Err(err::WS_CAPABILITY_DENIED);
        }
        let sig: [u8; 64] = body[213..].try_into().unwrap();
        if !sig::verify(&subject_pub, &[&b"obre1-ckpt-v1"[..], &hd.raw].concat(), &sig) {
            return Err(err::AUTH_FAILED);
        }
        let active = self.active.as_ref().map(|c| c.id).unwrap_or(ZERO16);
        let cas_ok = hd.prev_checkpoint_id == active
            && hd.covers_seq <= self.head_seq
            && self.chain_at(hd.covers_seq) == Some(hd.covers_chain_hash)
            && store::ckpt(&self.sh.db.lock().unwrap(), &self.room_id, &hd.checkpoint_id).ok().flatten().is_none()
            && self.sh.blob_digest(&self.sh.ckpt_path(&self.room_id, &hd.checkpoint_id)) == Some((hd.blob_len, hd.blob_sha256));
        if !cas_ok {
            return Err(err::CAS_CONFLICT);
        }
        let status: u8 = if role == 4 { 2 } else { 1 };
        let now = self.now();
        let vms = if status == 2 { Some(now as i64) } else { None };
        let r = self.sh.db.lock().unwrap().execute(
            "INSERT INTO checkpoints(room_id, ckpt_id, prev, epoch, covers_seq, header, sig, status, verified_ms, author_cap) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            rusqlite::params![&self.room_id[..], &hd.checkpoint_id[..], &hd.prev_checkpoint_id[..], hd.epoch as i64, hd.covers_seq as i64, &hd.raw, &sig[..], status as i64, vms, &cap_id[..]],
        );
        if r.is_err() {
            return Err(err::CAS_CONFLICT);
        }
        let _ = self.sh.db.lock().unwrap().execute("UPDATE rooms SET active_ckpt=?2 WHERE room_id=?1", rusqlite::params![&self.room_id[..], &hd.checkpoint_id[..]]);
        self.active = store::ckpt(&self.sh.db.lock().unwrap(), &self.room_id, &hd.checkpoint_id).ok().flatten();
        self.recompute_verified();
        tracing::info!(room = %self.tag, seq = hd.covers_seq, status, "checkpoint committed");
        // Driver call BUILD-1 Q2: live peers get the header (SYNC_CHECKPOINT, 278 B) before the status.
        let mut b = Vec::with_capacity(278);
        b.push(status);
        b.extend_from_slice(&hd.raw);
        b.extend_from_slice(&sig);
        // The author's cap goes first to a socket that has not seen it, so the header's signature checks.
        let mut cc = None;
        let ids: Vec<u64> = self.socks.keys().copied().filter(|k| *k != id).collect();
        for k in ids {
            self.send_cap_once(k, &cap_id, &mut cc);
        }
        self.broadcast(wire::encode(ft::SYNC_CHECKPOINT, self.cur_epoch, 0, &b), Some(id));
        self.broadcast(self.status_frame(&hd.checkpoint_id, status), None);
        Ok(())
    }

    fn attest(&mut self, h: &Header, body: &[u8], role: u8, cap_id: [u8; 16], subject_pub: [u8; 32]) -> Result<(), u16> {
        if role < 3 {
            return Err(err::WS_CAPABILITY_DENIED);
        }
        if h.epoch != self.cur_epoch {
            return Err(err::EPOCH_STALE);
        }
        let a = wire::parse_attest(body)?;
        if a.cap_id != cap_id {
            return Err(err::WS_CAPABILITY_DENIED);
        }
        let dispute = h.ftype == ft::CHECKPOINT_DISPUTE;
        let label: &[u8] = if dispute { b"obre1-dispute-v1" } else { b"obre1-attest-v1" };
        if !sig::verify(&subject_pub, &wire::attest_msg(label, &self.room_id, &a), &a.sig) {
            return Err(err::AUTH_FAILED);
        }
        let Some(act) = self.active.as_ref().filter(|c| c.id == a.checkpoint_id) else { return Err(err::CAS_CONFLICT) };
        if act.author_cap == cap_id {
            return Ok(());
        }
        let hd = wire::parse_ckpt_header(&act.header)?;
        let id = act.id;
        let kind = if dispute { 2 } else { 1 };
        if !dispute && a.digest != hd.keyed_state_digest {
            return Ok(());
        }
        let _ = self.sh.db.lock().unwrap().execute(
            "INSERT OR REPLACE INTO attests(room_id, ckpt_id, cap_id, kind) VALUES (?1,?2,?3,?4)",
            rusqlite::params![&self.room_id[..], &id[..], &cap_id[..], kind],
        );
        let count: i64 = self
            .sh
            .db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM attests WHERE room_id=?1 AND ckpt_id=?2 AND kind=?3", rusqlite::params![&self.room_id[..], &id[..], kind], |r| r.get(0))
            .unwrap_or(0);
        if !dispute && act.status == 1 && (role == 4 || count >= 1) {
            let _ = self.sh.db.lock().unwrap().execute("UPDATE checkpoints SET status=2, verified_ms=?3 WHERE room_id=?1 AND ckpt_id=?2", rusqlite::params![&self.room_id[..], &id[..], self.now() as i64]);
            self.active = store::ckpt(&self.sh.db.lock().unwrap(), &self.room_id, &id).ok().flatten();
            self.recompute_verified();
            self.broadcast(self.status_frame(&id, 2), None);
        } else if dispute && (role == 4 || count >= 2) {
            let prev = act.prev;
            let _ = self.sh.db.lock().unwrap().execute("UPDATE checkpoints SET status=3 WHERE room_id=?1 AND ckpt_id=?2", rusqlite::params![&self.room_id[..], &id[..]]);
            let prev_opt: Option<Vec<u8>> = if prev == ZERO16 { None } else { Some(prev.to_vec()) };
            let _ = self.sh.db.lock().unwrap().execute("UPDATE rooms SET active_ckpt=?2 WHERE room_id=?1", rusqlite::params![&self.room_id[..], prev_opt]);
            self.active = if prev == ZERO16 { None } else { store::ckpt(&self.sh.db.lock().unwrap(), &self.room_id, &prev).ok().flatten() };
            self.recompute_verified();
            tracing::warn!(room = %self.tag, "checkpoint rolled back after dispute; author flagged");
            self.broadcast(self.status_frame(&id, 3), None);
        }
        Ok(())
    }

    fn rotate(&mut self, id: u64, h: &Header, body: &[u8], role: u8) -> Result<(), u16> {
        if role < 4 {
            return Err(err::WS_CAPABILITY_DENIED);
        }
        let rec = wire::parse_epoch_record(body)?;
        if h.epoch != self.cur_epoch + 1 || rec.new_epoch != h.epoch {
            return Err(err::EPOCH_STALE);
        }
        if rec.room_id != self.room_id {
            return Err(err::BAD_FRAME);
        }
        // B27 "no wrap for a revoked cap" across epochs: the revoked set of every earlier record counts.
        if rec.wrap_caps.iter().any(|c| self.revoked.contains(c)) {
            return Err(err::BAD_FRAME);
        }
        let issuer_ok = rec.issuer_pub == self.admin_pub || self.admin_subject_valid(&rec.issuer_pub);
        let msg = [&b"obre1-epoch-v1"[..], &body[..rec.unsigned_len]].concat();
        if !issuer_ok || !sig::verify(&rec.issuer_pub, &msg, &rec.sig) {
            return Err(err::AUTH_FAILED);
        }
        if rec.prev_record_hash != self.last_record_hash {
            return Err(err::CAS_CONFLICT);
        }
        let seq = self.head_seq + 1;
        let ch = wire::chain_hash(&self.head_hash, seq, rec.new_epoch, ft::EPOCH_ROTATE, body);
        let e = SeqEntry { seq, prev_chain_hash: self.head_hash, chain_hash: ch, ts_ms: self.now(), entry_type: ft::EPOCH_ROTATE, epoch: rec.new_epoch, entry: body.to_vec() };
        if store::append(&mut self.sh.db.lock().unwrap(), &self.room_id, &e, None, None, Some(rec.new_epoch), &rec.revoked).is_err() {
            return Err(err::QUOTA_EXCEEDED);
        }
        self.head_seq = seq;
        self.head_hash = ch;
        self.cur_epoch = rec.new_epoch;
        self.last_record_hash = wire::sha256(&[body]);
        self.storage += body.len() as u64;
        self.revoked.extend(rec.revoked.iter().copied());
        if rec.trim {
            self.trim_seq = seq;
        }
        // Close every socket whose chain holds a revoked cap_id before fanning out (KILL-06: within 100 ms).
        let mut dead: Vec<u64> = self.socks.iter().filter(|(_, s)| s.chain_ids.iter().any(|c| self.revoked.contains(c))).map(|(k, _)| *k).collect();
        if self.sh.limits.mutant("firstOnlyBatchRevoke") {
            dead.truncate(1);
        }
        // AINV-09: presigned PUTs bound to a revoked cap go at once.
        if !self.sh.limits.mutant("statelessPresignAfterRevoke") {
            self.sh.purge(Some((&self.room_id, &self.revoked)));
        }
        let mut gone = vec![];
        for k in dead {
            if let Some(s) = self.socks.remove(&k) {
                s.tx.close_with(err::REVOKED, self.cur_epoch, 0);
                s.tx.kill.notify_one();
                gone.push(s.cap_id);
            }
        }
        for c in gone {
            self.peer_gone(&c);
        }
        tracing::info!(room = %self.tag, epoch = self.cur_epoch, revoked = rec.revoked.len(), "epoch rotated");
        // The sender gets OP_ACK (zero op_id, seq, chain hash), the rest OP_FANOUT (driver's pick
        // 2026-11-29, matching BUILD-1's client, which applies its own record on that OP_ACK).
        self.ack(id, &ZERO16, seq, &ch, h.request_id);
        self.fanout_entry(&e, Some(id));
        Ok(())
    }

    /// 5.10: the subject of an ADMIN cert valid at the relay's check time (B13 expiry and min_epoch on
    /// every cert of its chain, none revoked).
    fn admin_subject_valid(&self, pubk: &[u8; 32]) -> bool {
        let now_s = self.now() / 1000;
        for (_, chain) in store::all_caps(&self.sh.db.lock().unwrap(), &self.room_id).unwrap_or_default() {
            let mut r = wire::Rd::new(&chain);
            let Ok(cs) = wire::parse_chain(&mut r) else { continue };
            if cs.iter().any(|c| (c.expires_at != 0 && now_s >= c.expires_at) || c.min_epoch > self.cur_epoch) {
                continue;
            }
            if cs[0].role == 4 && &cs[0].subject_pub == pubk && sig::validate_chain(&cs, &self.room_id, &self.admin_pub, |c| self.revoked.contains(c)).is_ok() {
                return true;
            }
        }
        false
    }

    /// Prune 24 h after VERIFIED (5.11) and drop uploads never committed within 1 h (5.15).
    fn maintain(&mut self) {
        let now = self.now();
        // B5 boxes carry a 24 h link cert lifetime: an unclaimed box past that lifetime is useless,
        // so the room sweep burns it rather than keeping the sealed key material around.
        let _ = store::boxes_expire(&self.sh.db.lock().unwrap(), &self.room_id, now.saturating_sub(DAY_MS), now.saturating_sub(store::BOX_CLAIM_MS));
        if let Some(v) = self.verified.as_ref() {
            if v.verified_ms.is_some_and(|t| now >= t + DAY_MS) && v.covers_seq > self.pruned_upto {
                let rid = &self.room_id[..];
                let freed: i64 = self
                    .sh
                    .db
                    .lock()
                    .unwrap()
                    .query_row("SELECT COALESCE(SUM(length(entry)),0) FROM log WHERE room_id=?1 AND seq<=?2 AND entry_type!=80", rusqlite::params![rid, v.covers_seq as i64], |r| r.get(0))
                    .unwrap_or(0);
                let _ = self.sh.db.lock().unwrap().execute("DELETE FROM log WHERE room_id=?1 AND seq<=?2 AND entry_type!=80", rusqlite::params![rid, v.covers_seq as i64]);
                let _ = self.sh.db.lock().unwrap().execute("DELETE FROM op_ids WHERE room_id=?1 AND seq<=?2", rusqlite::params![rid, v.covers_seq as i64]);
                self.storage = self.storage.saturating_sub(freed as u64);
                self.pruned_upto = v.covers_seq;
                // Keep only the newest VERIFIED blob and anything newer; the previous one had its 24 h.
                let keep: HashSet<[u8; 16]> = {
                    let mut k = HashSet::new();
                    let mut cur = self.active.as_ref().map(|c| c.id);
                    while let Some(id) = cur {
                        k.insert(id);
                        if id == v.id {
                            break;
                        }
                        cur = store::ckpt(&self.sh.db.lock().unwrap(), &self.room_id, &id).ok().flatten().map(|c| c.prev).filter(|p| *p != ZERO16);
                    }
                    k
                };
                let gone = self.gc_ckpt_files(|id, committed, _| committed && !keep.contains(id));
                self.storage = self.storage.saturating_sub(gone);
                tracing::info!(room = %self.tag, upto = v.covers_seq, "pruned");
            }
        }
        let sh = self.sh.clone();
        let rid = self.room_id;
        let gone = self.gc_ckpt_files(|id, committed, mtime_ms| !committed && now.saturating_sub(mtime_ms) >= 3_600_000 && store::ckpt(&sh.db.lock().unwrap(), &rid, id).ok().flatten().is_none());
        self.storage = self.storage.saturating_sub(gone);
    }

    /// Delete checkpoint files matching `pred`; returns the bytes freed (design-gate U1, round 2).
    fn gc_ckpt_files(&self, pred: impl Fn(&[u8; 16], bool, u64) -> bool) -> u64 {
        let mut freed = 0u64;
        let Ok(dir) = std::fs::read_dir(self.sh.ckpt_dir(&self.room_id)) else { return 0 };
        for e in dir.flatten() {
            let name = e.file_name();
            let Some(id) = hex::decode(name.to_string_lossy().as_bytes()).ok().filter(|v| v.len() == 16) else { continue };
            let id = wire::a16(&id);
            let committed = store::ckpt(&self.sh.db.lock().unwrap(), &self.room_id, &id).ok().flatten().is_some();
            let mtime = e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            if pred(&id, committed, mtime) {
                let len = e.metadata().map(|m| m.len()).unwrap_or(0);
                if std::fs::remove_file(e.path()).is_ok() {
                    freed += len;
                }
            }
        }
        freed
    }
}

/// The 32-bit peer tag of a cap (SPEC 2.5.1).
pub fn tag32(cap: &[u8; 16]) -> [u8; 4] {
    wire::sha256(&[b"obmp-peer-v1", cap])[..4].try_into().unwrap()
}

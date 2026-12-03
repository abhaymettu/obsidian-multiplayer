// Room client: SPEC 4.4 (outbox, liveness), 5.6 (handshake, plans), 5.7 (client op order), 5.8 (chain, equivocation),
// 5.9 (presence), 5.10 (epoch records), 5.11 (checkpoints, election, attestation), 5.14 (stamps), 5.19 (cert cache).
import { LoroDoc, decodeImportBlobMeta } from "loro-crdt";
import { guardImportBlob, guardImportMeta, metaSpans } from "../doc/inspect.js";
import { scratchDoc, scratchScope } from "../doc/scratch.js";
import type { ClockPort, RandomPort, Socket, StorePort, TransportPort } from "../ports.js";
import * as W from "../wire/index.js";
import * as C from "../crypto/index.js";
import { b64u, cat, cmp, eq, hex, isZero, u32, u64, unhex, zeros, Reader, utf8, A } from "../util/bytes.js";
import { vvOf } from "../doc/vv.js";

// client pacing mirrors the relay buckets (5.1, contract op_rate/op_burst, ephemeral_rate/ephemeral_burst)
export const OP_RATE = 60, OP_BURST = 120, EPH_RATE = 30, EPH_BURST = 60, RATE_RETRY_MS = 1_000;
export const PING_IDLE_MS = 25_000, PONG_WAIT_MS = 1_500, BACKOFF_MIN_MS = 250, BACKOFF_MAX_MS = 30_000, EPOCH_ASK_MS = 5_000;
/** a CAP_QUERY with no echoed CAP_CERTS reply resolves from the cache after this (relays that do not echo yet; plain 9) */
export const CAP_REPLY_WAIT_MS = 3_000;
/** Sum of update bytes a coalesced run may take in; the merged export is checked against UPDATE_MAX again. */
export const MERGE_INPUT_MAX = 512 * 1024;
export const COMPACT_SEQS = 256, COMPACT_BYTES = 256 * 1024, ONLINE_MS = 10_000;
/** recent sequenced entries kept for relay-tail repair; older or larger tails detach rather than guessing */
export const TAIL_CACHE_MAX_ENTRIES = 1024, TAIL_CACHE_MAX_BYTES = 32 * 1024 * 1024;

export interface Me { capId: Uint8Array; seed: Uint8Array; kxPriv: Uint8Array; chain: Uint8Array[]; role: number }
/** a WRITE or ADMIN cap held by a person: agent caps never author checkpoints or fork reports (E-A3) */
export const personWriter = (c: CapInfo): boolean => { if (c.role < 3) return false; try { return !C.isAgent(c.certs[0]); } catch { return false; } };
export interface CapInfo { capId: Uint8Array; role: number; pub: Uint8Array; kxPub: Uint8Array; chain: Uint8Array[]; certs: W.CapCert[] }
export interface Applied { docId: Uint8Array; kind: number; update: Uint8Array; capId: Uint8Array | null; seq: bigint; checkpoint: boolean; /** an entry this device had already applied before a restart (seq <= stored HWM): our own ops come back here */ replay?: boolean; /** hex SHA-256 of the sequenced entry (the quarantine key) */ opHash?: string; /** delivered before SYNC_DONE (catch-up): the engine may batch it */ catchup?: boolean; /** decodeImportBlobMeta(update).partialEndVersionVector, already decoded by the room */ endVV?: Map<string, number>; /** headerSpans(update), from the same decode */ spans?: Array<{ peer: bigint; from: number; to: number }>; /** that decode itself: the reused-OpId guard reads it instead of decoding again (KILL-12) */ meta?: ReturnType<typeof decodeImportBlobMeta>; /** the author's verified chain (import rules, 2.4) */ author?: CapInfo; /** the relay's sequencing time of the entry (ms since epoch), when it carries one */ tsMs?: number; /** E-A9 B14: with `hooks.judges`, the engine calls this once it accepts the entry; confirmed_vv advances only then */ confirm?: () => void }
export interface PresenceRx { capId: Uint8Array; plain: W.PresencePlain; role: number }
export interface RoomHooks {
  apply(a: Applied): void | Promise<void>;
  /** E-A9 B14: the engine judges every entry (2.4 import rules) and calls `Applied.confirm` on acceptance; own entries
   *  on OP_ACK pass `judgeOwn` first. Unset: confirmed_vv advances at decode, as before. */
  judges?: boolean;
  judgeOwn?(docId: Uint8Array, kind: number, body: Uint8Array, seq?: bigint, spans?: Array<{ peer: bigint; from: number; to: number }>): boolean;
  /** C19: true while this device's own cap is paused (an agent key): queued ops stay in the outbox, unsent */
  holdOutbox?(): boolean;
  /** end of one OP_BATCH frame: the engine imports the catch-up entries it buffered (one Loro importBatch per doc) */
  flush?(): void;
  /** runs `f` (a remote decode) in the Worker's decode watchdog window under `key` (4.3 item 5); a trap is reported
   *  (with `capId`, the entry's author) and rethrown */
  watched?<T>(key: string, f: () => T, capId?: Uint8Array | null): T;
  alert(code: string, detail: string, capId?: Uint8Array): void;
  status(): void;
  /** a connect attempt failed (the relay is out of reach; the room retries with backoff) */
  unreachable?(): void;
  presence?(p: PresenceRx): void;
  /** PEER_GONE (0.2.4): the last socket of this cap left the room */
  peerGone?(capId: Uint8Array): void;
  stamp?(s: C.StampPlain & { deviceTag: Uint8Array; fileTag: Uint8Array; slot: number }): void;
  snapshotDocs?(): Array<[Uint8Array, Uint8Array]> | Promise<Array<[Uint8Array, Uint8Array]>>;
  /** drain the engine's import buffer (and the cold-doc loads it waits on) and check cold docs' queued updates, so
   *  confirmed_vv is final through the head before a checkpoint is checked (design-gate C36, U2 on ea43c53) */
  settle?(): Promise<void>;
  /** per doc version vector as [peer, exclusive end] pairs (scratch-doc check, ADR-15) */
  docVV?(docId: Uint8Array): Array<[bigint, number]>;
  synced?(): void;
  /** Merge several kind-1 updates of one doc into one (outbox coalescing); null keeps them apart. */
  coalesce?(docId: Uint8Array, updates: Uint8Array[]): Uint8Array | null;
  /** The outbox just drained: every local change is on the relay. */
  drained?(): void;
  /** SYNC_DONE, catch-up and stamps applied, before the outbox is flushed: drop redundant offline batches (SPEC 6.6). */
  beforeFlush?(): void | Promise<void>;
}
export interface RoomOptions {
  roomId: Uint8Array; adminPub: Uint8Array; me: Me; keyring: Map<number, Uint8Array>;
  transport: TransportPort; relayUrl: string; store: StorePort; clock: ClockPort; random: RandomPort; hedger: C.Hedger;
  hooks: RoomHooks; compactSeqs?: number; compactBytes?: number; httpBase?: string;
  /** kill-suite null arms (UNIFIED-SPEC 6.2); production never sets it */
  mutant?: { noSponsorCascade?: boolean; agentCheckpointQuorum?: boolean };
}
type State = "live" | "catching-up" | "offline" | "detached";
interface Pending { opId: Uint8Array; ftype: number; plain: Uint8Array; stored?: boolean; /** handed to a socket at least once, or loaded from the store (it may have been) */ everSent?: boolean;
  /** in memory only: the Loro update's partial start/end version vectors when known at submit (a local commit) */ meta?: { start: Map<string, number>; end: Map<string, number> } }
interface Sent { body: Uint8Array; ftype: number; epoch: number; retry?: boolean; /** sha256(body), from buildOp */ opHash?: Uint8Array }
interface TailRecovery { relaySeq: bigint; relayHash: Uint8Array; entries: W.SequencedEntry[]; next: number; started: boolean }

const kh = (b: Uint8Array) => hex(b);
const isInvalidState = (e: unknown) => (e as { name?: string })?.name === "InvalidStateError";

export class RoomClient {
  readonly roomB64u: string;
  state: State = "offline";
  curEpoch = 0;
  head = { seq: 0n, hash: zeros(32) };
  hwm = { epoch: 0, seq: 0n, hash: zeros(32) };
  contStart = 1n;                        // first seq of the continuous verified range
  chainAt = new Map<bigint, Uint8Array>();
  entryHashes = new Map<string, bigint>(); // SHA256(entry) -> seq
  private seqHash = new Map<bigint, string>(); // seq -> SHA256(entry), for the parent frontier
  private tailEntries = new Map<bigint, W.SequencedEntry>();
  private tailEntryBytes = 0;
  private tailRecovery: TailRecovery | null = null;
  caps = new Map<string, CapInfo>();
  revoked = new Map<string, bigint>();
  /** CAP_QUERY waiters by request_id. The relay echoes the query's request_id in its CAP_CERTS reply and pushes
   *  unasked lists with 0 (driver 2026-11-30, design-gate plain 9). A relay that does not echo yet is answered from
   *  the cache after CAP_REPLY_WAIT_MS (its reply's caps are in the cache by then). */
  private capWaiters: Array<{ id: number; f: () => void; t: unknown }> = [];
  private capWait(id: number, f: () => void) {
    const w = { id, f, t: null as unknown };
    w.t = this.o.clock.setTimeout(() => { const i = this.capWaiters.indexOf(w); if (i >= 0) { this.capWaiters.splice(i, 1); f(); } }, CAP_REPLY_WAIT_MS);
    this.capWaiters.push(w);
  }
  records = new Map<number, W.EpochRecord>();
  lastRecordHash = zeros(32);
  outbox: Pending[] = [];
  private opTok = OP_BURST; private ephTok = EPH_BURST; private tokAt = 0;
  private paceT: unknown = null; private presT: unknown = null; private presPending: W.PresencePlain | null = null;
  private refillTok() { const now = this.o.clock.now(); const dt = Math.max(0, now - this.tokAt) / 1000; this.tokAt = now; this.opTok = Math.min(OP_BURST, this.opTok + dt * OP_RATE); this.ephTok = Math.min(EPH_BURST, this.ephTok + dt * EPH_RATE); }
  private schedulePace(ms: number) { if (this.paceT) return; this.paceT = this.o.clock.setTimeout(() => { this.paceT = null; void this.enqueue(() => this.flushOutbox()); }, ms); }
  sent = new Map<string, Sent>();
  ownHold = new Map<bigint, Sent>();
  undecrypted: W.SequencedEntry[] = [];
  confirmed = new Map<string, VV>();
  /** true when a checkpoint join could not rebuild confirmed_vv exactly (bundle versions do not reproduce the header's
   *  keyed_state_digest): this device then neither attests nor disputes, so it raises no false CHECKPOINT_DISPUTE */
  confirmedApprox = false;
  /** highest epoch whose record this device chained; lastRecordHash is that record's hash (persisted as "rectip") */
  recTip = 0;
  activeCkpt = zeros(16);
  activeCkptStatus = 0;
  coversSeq = 0n;
  coversChainHash = zeros(32);
  tailBytes = 0;
  rotatedSinceCkpt = false;
  online = new Map<string, number>();
  quarantined = new Set<string>();
  /** entries up to this seq were applied before the last restart */
  replayTo = 0n;
  stats = { pings: 0, reconnects: 0, equivocations: 0, rollbacks: 0, coalesced: 0, checkpointsCommitted: 0, attests: 0, disputes: 0 };
  private sock: Socket | null = null;
  private queue: Promise<void> = Promise.resolve();
  private idleT: unknown = null; private pongT: unknown = null; private reconnT: unknown = null; private electT: unknown = null; private epochAskT: unknown = null;
  private backoff = 0;
  private quotaAlerted = false;
  private stopped = false;
  private suspended = false;
  plan = 1;
  private ckptPhase: { coversSeq: bigint; coversChainHash: Uint8Array } | null = null;
  private reqId = 1;
  private pendingFetch = false;
  /** a verified checkpoint is announced but not yet imported: the engine holds catch-up entries for it (one Loro batch) */
  get checkpointPending() { return this.pendingFetch; }
  private reaskFrom: bigint | null = null;
  private gapAsk: bigint | null = null;
  /** 5.8 (b) reports from caps whose role is not known yet: checked once CAP_CERTS resolves the cap. */
  private forkReports = new Map<string, { lastSeq: bigint; chain16: Uint8Array }>();

  readonly o: RoomOptions;
  constructor(o: RoomOptions) {
    this.o = o;
    this.roomB64u = b64u(o.roomId);
    for (const e of o.keyring.keys()) this.curEpoch = Math.max(this.curEpoch, e);
  }

  // ---------- persistence ----------
  private async storeOp<T>(f: () => Promise<T>): Promise<T> {
    try { return await f(); }
    catch (e) { if (!isInvalidState(e)) throw e; await this.o.store.reopen(); return await f(); }
  }
  async load(): Promise<void> {
    const h = await this.storeOp(() => this.o.store.get("hwm", this.roomB64u));
    if (h) {
      const r = new Reader(h); this.hwm = { epoch: r.u32(), seq: r.u64(), hash: r.bytes(32) };
      this.chainAt.set(this.hwm.seq, this.hwm.hash); this.replayTo = this.hwm.seq;
      // resume from the chain point our persisted docs cover: entries after it may never have reached a snapshot
      // (a crash or a killed Worker inside the persist debounce); the HWM still guards against rollback
      const a = await this.storeOp(() => this.o.store.get("applied", this.roomB64u));
      if (a) { const ra = new Reader(a); const seq = ra.u64(), hash = ra.bytes(32); if (seq <= this.hwm.seq) { this.head = { seq, hash }; this.chainAt.set(seq, hash); this.contStart = seq + 1n; this.confFloor = seq; if (ra.left > 0) this.decodeConfirmed(ra); } }
    }
    const rs = await this.storeOp(() => this.o.store.get("rstate", this.roomB64u));
    if (rs) this.loadRState(rs);
    const rt = await this.storeOp(() => this.o.store.get("rectip", this.roomB64u));
    if (rt && rt.length === 36) { const r = new Reader(rt); this.recTip = r.u32(); this.lastRecordHash = r.bytes(32); }
    const q = await this.storeOp(() => this.o.store.get("quarantine", this.roomB64u));
    if (q) for (let i = 0; i + 32 <= q.length; i += 32) this.quarantined.add(kh(q.subarray(i, i + 32)));
    const ad = await this.storeOp(() => this.o.store.get("attest", this.roomB64u));
    if (ad && ad.length > 8) { try { const r = new Reader(ad); const at = r.u64(); this.attestDue = { q: W.decodeCkptHeader(ad.subarray(8)), at }; } catch { this.attestDue = null; } }
    // outbox: a manifest of op_ids ("outbox") plus one entry per op ("outbox-e"), so a submit writes O(1) plaintext
    const ob = await this.storeOp(() => this.o.store.get("outbox", this.roomB64u));
    if (ob) {
      const r = new Reader(ob); const n = r.u32();
      for (let i = 0; i < n; i++) {
        const opId = r.bytes(16);
        const e = await this.storeOp(() => this.o.store.get("outbox-e", `${this.roomB64u}:${hex(opId)}`));
        if (e && e.length >= 1) this.outbox.push({ opId, ftype: e[0], plain: e.slice(1), everSent: true });
      }
    }
  }
  private async saveOutbox() {
    await this.storeOp(() => this.o.store.put("outbox", this.roomB64u, cat(u32(this.outbox.length), ...this.outbox.map((p) => p.opId))));
  }
  private entryKey(opId: Uint8Array) { return `${this.roomB64u}:${hex(opId)}`; }
  async clearOutbox() {
    for (const p of this.outbox) await this.storeOp(() => this.o.store.del("outbox-e", this.entryKey(p.opId))).catch(() => undefined);
    this.outbox = []; await this.saveOutbox().catch(() => undefined);
  }

  /** revoked set and active checkpoint, so an offline cold boot keeps ADR-08 and the 5.8 fingerprint (design-gate R3, R4) */
  private lastRState: Uint8Array | null = null;
  private async saveRState() {
    const rev = [...this.revoked].map(([k, q]) => cat(unhex(k), u64(q)));
    const b = cat(u32(rev.length), ...rev, this.activeCkpt, Uint8Array.of(this.activeCkptStatus), u64(this.coversSeq), this.coversChainHash);
    if (this.lastRState && eq(b, this.lastRState)) return; this.lastRState = b;   // every OP_ACK lands here: compare, no hash
    await this.storeOp(() => this.o.store.put("rstate", this.roomB64u, b)).catch(() => { this.lastRState = null; });
  }
  private loadRState(b: Uint8Array) {
    try {
      const r = new Reader(b); const n = r.u32(); const rev = new Map<string, bigint>();
      for (let i = 0; i < n; i++) { const id = r.bytes(16); rev.set(kh(id), r.u64()); }
      const ck = r.bytes(16), st = r.u8(), cs = r.u64(), ch = r.bytes(32);
      for (const [k, q] of rev) if (!this.revoked.has(k)) this.revoked.set(k, q);
      this.activeCkpt = ck; this.activeCkptStatus = st; this.coversSeq = cs; this.coversChainHash = ch;
    } catch { /* unreadable: the records walk and checkpoint frames rebuild it online */ }
  }
  private async saveHwm() {
    await this.saveRState();
    // a checkpoint not imported yet: the head past covers_seq names state this device does not hold (design-gate C24)
    if (this.pendingFetch) return;
    if (this.head.seq < this.hwm.seq) return; // never decreases (KILL-03B)
    this.hwm = { epoch: this.curEpoch, seq: this.head.seq, hash: this.head.hash };
    await this.storeOp(() => this.o.store.put("hwm", this.roomB64u, cat(u32(this.hwm.epoch), u64(this.hwm.seq), this.hwm.hash)));
  }
  /** Rejoin from DETACHED (5.6 B15): drop relay state, keep docs and outbox. */
  async rejoin() {
    this.head = { seq: 0n, hash: zeros(32) }; this.hwm = { epoch: 0, seq: 0n, hash: zeros(32) }; this.pendingFetch = false; this.ckptPhase = null; this.ckptTask = null; this.chainAt.clear(); this.entryHashes.clear(); this.seqHash.clear();
    this.tailEntries.clear(); this.tailEntryBytes = 0; this.tailRecovery = null; this.contStart = 1n; this.records.clear(); this.lastRecordHash = zeros(32); this.activeCkpt = zeros(16); this.coversSeq = 0n; this.coversChainHash = zeros(32); this.deferredAttest = null; this.liveHeaders.clear(); this.hdrWait.clear(); this.authorPrev.clear(); this.prevCkpt = null; this.activeAuthor = null;
    this.confirmed.clear(); this.confLog = []; this.confFloor = 0n; this.confirmedApprox = false; this.recTip = 0;
    await this.storeOp(() => this.o.store.del("rectip", this.roomB64u)).catch(() => undefined);
    await this.saveRState();
    await this.storeOp(() => this.o.store.del("hwm", this.roomB64u)); await this.storeOp(() => this.o.store.del("applied", this.roomB64u)).catch(() => undefined); this.replayTo = 0n;
    this.state = "offline"; this.stopped = false; this.connect();
  }

  // ---------- keys ----------
  private keyCache = new Map<number, { k: Uint8Array; keys: C.EpochKeys }>();
  keys(e: number): C.EpochKeys | null {
    const k = this.o.keyring.get(e); if (!k) return null;
    const c = this.keyCache.get(e); if (c && c.k === k) return c.keys;
    const keys = C.epochKeys(k, this.o.roomId, e); this.keyCache.set(e, { k, keys }); return keys;
  }
  // the live head, not the last checkpoint: a forked log diverges the words at once, where a checkpoint
  // fingerprint only moved at attestation time and a relay could serve a stale-but-verified one to both sides
  safetyFingerprint(): string { return C.safetyFingerprint(this.o.adminPub, this.head.seq, this.head.hash); }

  // ---------- connection lifecycle ----------
  private enqueue(f: () => Promise<void> | void) {
    this.queue = this.queue.then(f).catch((e) => { this.o.hooks.alert("ERR_INTERNAL", String((e as Error)?.message ?? e)); });
    return this.queue;
  }
  idle(): Promise<void> { return this.queue; }
  connect() {
    if (this.stopped || this.suspended || this.state === "detached") return;
    if (this.sock?.open) return;
    const url = `${this.o.relayUrl.replace(/^http/, "ws")}/v1/ws?room=${this.roomB64u}`;
    this.o.transport.open(url).then((s) => {
      if (this.stopped || this.suspended) { s.close(1000); return; }
      this.sock = s; this.plan = 1; this.ckptPhase = null;
      s.onMessage((f) => {
        this.touch(); this.framesQueued++;
        void this.enqueue(async () => { this.framesQueued--; try { await this.onFrame(f); } finally { if (this.liveRunOpen && this.framesQueued === 0) await this.closeLiveRun(); } });
      });
      s.onClose(() => { if (this.liveRunOpen) void this.enqueue(() => this.liveRunOpen ? this.closeLiveRun() : undefined); if (this.sock === s) { this.sock = null; this.clearTimers(); this.dropInflight("socket closed"); if (this.state !== "detached") { this.state = "offline"; this.o.hooks.status(); } this.scheduleReconnect(); } });
      this.touch();
    }, () => { this.o.hooks.unreachable?.(); this.scheduleReconnect(); });
  }
  private scheduleReconnect() {
    if (this.stopped || this.suspended || this.state === "detached" || this.reconnT) return;
    const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.backoff);
    this.backoff = Math.min(this.backoff + 1, 20);
    const r = new Uint8Array(4); this.o.random.fill(r);
    // full jitter over [BACKOFF_MIN_MS, cap]: the floor keeps a zero RandomPort (KILL-07) from a 0 ms retry spin
    const delay = BACKOFF_MIN_MS + Math.floor(((r[0] << 24 | r[1] << 16 | r[2] << 8 | r[3]) >>> 0) / 2 ** 32 * (cap - BACKOFF_MIN_MS));
    this.reconnT = this.o.clock.setTimeout(() => { this.reconnT = null; this.stats.reconnects++; this.connect(); }, delay);
  }
  /** A request whose reply can no longer come: the rotate promise rejects, an in-flight commit is forgotten. */
  private dropInflight(why: string) {
    const w = this.rotWaiter; this.rotWaiter = null; this.sent.delete(kh(zeros(16)));
    if (w) w.rej(new Error(`rotate not confirmed: ${why}`));
    this.commitInflight = false; this.pendingCommit = null;
  }
  private clearTimers() {
    for (const t of [this.idleT, this.pongT, this.presT]) if (t) this.o.clock.clearTimeout(t);
    this.idleT = this.pongT = this.presT = null; this.presPending = null;   // a held presence needs a live socket
    const w = this.capWaiters.splice(0); for (const x of w) { this.o.clock.clearTimeout(x.t); x.f(); }
  }
  private touch() {
    if (this.pongT) { this.o.clock.clearTimeout(this.pongT); this.pongT = null; }
    if (this.idleT) this.o.clock.clearTimeout(this.idleT);
    this.idleT = this.o.clock.setTimeout(() => { this.idleT = null; this.probe(); }, PING_IDLE_MS);
  }
  /** PING with a 1,500 ms PONG deadline; a silent socket is a zombie (4.4, FM-13). */
  probe() {
    if (this.suspended || this.stopped) return;
    const s = this.sock;
    if (!s || !s.open) { if (!this.reconnT) { this.backoff = 0; this.connect(); } return; }
    this.stats.pings++;
    s.send(W.encodeFrame(W.FT.PING, this.curEpoch, W.encodePing(BigInt(this.o.clock.now()))));
    if (this.pongT) this.o.clock.clearTimeout(this.pongT);
    this.pongT = this.o.clock.setTimeout(() => { this.pongT = null; if (this.sock === s) { this.sock = null; this.clearTimers(); this.dropInflight("socket silent"); this.state = "offline"; this.o.hooks.status(); try { s.close(4000); } catch { /* already gone */ } this.backoff = 0; this.scheduleReconnect(); } }, PONG_WAIT_MS);
  }
  private drainWaiters: Array<() => void> = [];
  private notifyDrained() { for (const f of this.drainWaiters.splice(0)) f(); }
  private lifeGen = 0;
  async suspend(o?: { drainMs?: number }) {
    const drainMs = o?.drainMs;
    if (drainMs && this.outbox.length && this.sock?.open && !this.stopped) {
      const gen = ++this.lifeGen;
      await new Promise<void>((resolve) => {
        let t: unknown = null;
        const fin = () => { if (t !== null) { this.o.clock.clearTimeout(t); t = null; this.drainWaiters = this.drainWaiters.filter((f) => f !== fin); resolve(); } };
        this.drainWaiters.push(fin);
        t = this.o.clock.setTimeout(fin, drainMs);
      });
      // a resume (app back in front) or another suspend during the drain owns the socket now
      if (gen !== this.lifeGen) return;
    }
    const was = this.state;
    this.suspended = true; this.clearTimers(); if (this.reconnT) { this.o.clock.clearTimeout(this.reconnT); this.reconnT = null; } this.sock?.close(1000); this.sock = null; if (this.state !== "detached") this.state = "offline";
    // the socket's own close callback comes later (a real WebSocket, a Worker proxy) and no longer owns this.sock,
    // so the move to offline is reported here; stop() is the end of the room and reports nothing
    if (was !== this.state && !this.stopped) this.o.hooks.status();
  }
  /** A renewed chain (P0-5): the relay holds a live socket to the expiry it authenticated with, so a new socket
   *  authenticates with the renewed chain now (state, outbox and keys stay). */
  async reauth() { if (this.stopped || this.suspended || this.state === "detached" || !this.sock?.open) return; await this.suspend(); await this.resume(); }
  async resume() { this.lifeGen++; this.suspended = false; this.backoff = 0; if (this.sock?.open) this.probe(); else this.connect(); }
  async stop() { this.stopped = true; await this.suspend(); for (const t of [this.electT, this.epochAskT]) if (t) this.o.clock.clearTimeout(t); }
  private send(type: number, body: Uint8Array, epoch = this.curEpoch): number {
    const id = this.reqId; this.reqId = this.reqId >= 0xffffffff ? 1 : this.reqId + 1;   // never 0: 0 marks a pushed CAP_CERTS
    if (this.sock?.open) this.sock.send(W.encodeFrame(type, epoch, body, id));
    return id;
  }
  /** Stop this share for good with an alert (the engine found state it cannot rebuild: plain 13). */
  fail(code: string, detail: string) { this.detach(code, detail); }
  private detach(code: string, detail: string, capId?: Uint8Array) {
    if (code === "ERR_RELAY_EQUIVOCATION") this.stats.equivocations++; else if (code === "ERR_RELAY_ROLLBACK") this.stats.rollbacks++;
    this.o.hooks.alert(code, detail, capId);
    if (this.state === "detached") return;
    this.state = "detached"; this.clearTimers(); if (this.reconnT) { this.o.clock.clearTimeout(this.reconnT); this.reconnT = null; } this.dropInflight(code); this.sock?.close(1000); this.sock = null; this.o.hooks.status();
  }

  private rememberTailEntry(e: W.SequencedEntry) {
    if (this.tailEntries.has(e.seq)) return;
    const copy: W.SequencedEntry = { ...e, prevChainHash: e.prevChainHash.slice(), chainHash: e.chainHash.slice(), entry: e.entry.slice() };
    this.tailEntries.set(e.seq, copy);
    this.tailEntryBytes += copy.entry.length + 89;
    while (this.tailEntries.size > TAIL_CACHE_MAX_ENTRIES || this.tailEntryBytes > TAIL_CACHE_MAX_BYTES) {
      const first = this.tailEntries.keys().next().value;
      if (first === undefined) break;
      const old = this.tailEntries.get(first)!;
      this.tailEntryBytes -= old.entry.length + 89;
      this.tailEntries.delete(first);
    }
  }

  /** Build the repair plan for a relay head behind our high-water mark, or say why none is safe. */
  private prepareTailRecovery(seq: bigint, hash: Uint8Array): "ok" | "equivocation" | "rollback" | null {
    if (seq >= this.hwm.seq) return null;
    const known = seq === 0n ? zeros(32) : this.chainAt.get(seq);
    if (!known) return "rollback";
    if (!eq(known, hash)) return "equivocation";
    const entries: W.SequencedEntry[] = [];
    for (let q = seq + 1n; q <= this.hwm.seq; q++) {
      const e = this.tailEntries.get(q);
      if (!e || (e.entryType !== W.FT.OP_DELTA && e.entryType !== W.FT.OP_COMMENT)) return "rollback";
      entries.push(e);
    }
    this.tailRecovery = { relaySeq: seq, relayHash: hash.slice(), entries, next: 0, started: false };
    return "ok";
  }

  private startTailRecovery() {
    const r = this.tailRecovery;
    if (!r || r.started) return;
    r.started = true;
    for (const e of r.entries) this.send(e.entryType, e.entry, e.epoch);
  }

  private async finishTailRecovery() {
    this.tailRecovery = null;
    if (this.state !== "live") { this.state = "live"; this.o.hooks.status(); }
    await this.saveHwm();
    await this.flushOutbox();
    this.o.hooks.synced?.();
    this.maybeElect();
  }

  // ---------- inbound ----------
  private async onFrame(msg: Uint8Array) {
    if (this.state === "detached") return;
    let f: W.Frame;
    try { f = W.decodeFrame(msg); } catch (e) {
      // a frame from a relay speaking another wire version: no use retrying (P1-9)
      if (e instanceof W.WireError && e.code === "UNSUPPORTED_VERSION") return this.detach("UNSUPPORTED_VERSION", String(e));
      this.o.hooks.alert("ERR_BAD_FRAME", String(e)); return;
    }
    switch (f.type) {
      case W.FT.AUTH_CHALLENGE: return this.onChallenge(f);
      case W.FT.AUTH_OK: {
        const ok = W.decodeAuthOk(f.body); this.plan = ok.syncPlan;
        if (ok.syncPlan === 3 && !this.tailRecovery) return this.detach("ERR_RELAY_ROLLBACK", "relay does not know our high-water mark");
        // a new connection: ops sent on the old socket may never have arrived; resend every unacked op (same op_id, 4.4)
        for (const k of [...this.sent.keys()]) if (k !== kh(zeros(16))) this.sent.delete(k);
        this.state = "catching-up"; this.backoff = 0; this.reaskFrom = null; this.gapAsk = null; this.o.hooks.status(); return;
      }
      case W.FT.PONG: return;
      case W.FT.PING: this.send(W.FT.PONG, f.body); return;
      case W.FT.CAP_CERTS: {
        for (const ch of W.decodeCapCerts(f.body)) this.addCap(ch);
        const i = f.requestId === 0 ? -1 : this.capWaiters.findIndex((x) => x.id === f.requestId);   // 0: pushed, answers nothing
        if (i >= 0) { const x = this.capWaiters.splice(i, 1)[0]; this.o.clock.clearTimeout(x.t); x.f(); }
        return;
      }
      case W.FT.SYNC_CHECKPOINT: { await this.onSyncCheckpoint(f); return this.saveRState(); }
      case W.FT.OP_BATCH: { try { for (const e of W.decodeOpBatch(f.body)) { await this.onEntry(e); if ((this.state as State) === "detached") return; } } finally { this.o.hooks.flush?.(); } await this.afterBatch(); return; }
      case W.FT.OP_FANOUT: {
        this.checkHeaderEpoch(f.epoch); await this.onEntry(W.decodeSeqEntry(f.body));
        // KILL-12: while more frames wait behind this one, the engine keeps the entry in its batch; the run imports
        // (and the HWM is saved) once the queue drains, so a flood costs one Loro import per run, not per entry
        if (this.framesQueued > 0 && this.state === "live") { this.liveRunOpen = true; return; }
        return this.closeLiveRun();
      }
      case W.FT.SYNC_DONE: {
        const d = W.decodeSyncDone(f.body); this.gapAsk = null;
        if (d.headSeq < this.hwm.seq) {
          const r = this.prepareTailRecovery(d.headSeq, d.headHash);
          if (r === "equivocation") return this.detach("ERR_RELAY_EQUIVOCATION", `relay head ${d.headSeq} names another chain hash than ours`);
          if (r !== "ok") return this.detach("ERR_RELAY_ROLLBACK", `relay head ${d.headSeq} below high-water mark ${this.hwm.seq}`);
          this.startTailRecovery();
          return;
        }
        // plain 7: a head this device holds must carry the hash it holds for that seq (an equal seq included)
        { const known = d.headSeq > 0n ? this.chainAt.get(d.headSeq) : undefined; if (known && !eq(known, d.headHash)) return this.detach("ERR_RELAY_EQUIVOCATION", `relay head ${d.headSeq} names another chain hash than ours`); }
        if (this.ckptPhase && this.ckptPhase.coversSeq > this.head.seq && d.headSeq === this.ckptPhase.coversSeq) {
          // plan 2 with an empty tail: the signed checkpoint header is our chain head
          this.head = { seq: this.ckptPhase.coversSeq, hash: this.ckptPhase.coversChainHash }; this.chainAt.set(this.head.seq, this.head.hash); this.contStart = this.head.seq + 1n; this.ckptPhase = null;
        }
        if (d.headSeq > this.head.seq) {
          // asked once already from this very head and got nothing: the relay does not have our verified chain (5.8)
          if (this.reaskFrom === this.head.seq) return this.detach("ERR_RELAY_EQUIVOCATION", `relay head ${d.headSeq} but no entries after our verified seq ${this.head.seq}`);
          this.reaskFrom = this.head.seq;
          this.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: this.head.seq, sinceHash: this.head.hash })); return;
        }
        this.reaskFrom = null;
        if (this.pendingFetch && this.ckptTask) {
          // the checkpoint state is in before "synced"; the HWM follows the head only then (no entry may follow to save it
          // in afterBatch: load drops a saved point above the HWM, and the next start would pull the checkpoint again)
          await this.ckptTask();
          if (this.pendingFetch) return;                                 // not imported: detached
          await this.saveHwm();
        }
        if (this.o.hooks.beforeFlush) { try { await this.o.hooks.beforeFlush(); } catch (e) { this.o.hooks.alert("DISK_REPAIR_FAILED", String((e as Error)?.message ?? e)); } }
        if (this.state !== "live") { this.state = "live"; this.o.hooks.status(); }
        await this.flushOutbox(); this.o.hooks.synced?.(); this.maybeElect();
        if (this.attestDue && !this.resuming) { this.resuming = true; void this.resumeAttest().catch(() => undefined).finally(() => { this.resuming = false; }); }
        return;
      }
      case W.FT.OP_ACK: return this.onAck(f);
      case W.FT.ERROR: return this.onError(f);
      case W.FT.EPHEMERAL: return this.onEphemeral(f);
      case W.FT.PEER_GONE: this.o.hooks.peerGone?.(f.body.slice(0, 16)); return;
      case W.FT.STAMP_FANOUT: return this.onStampFanout(f);
      case W.FT.CHECKPOINT_STATUS: { await this.onCkptStatus(f); return this.saveRState(); }
      default: return;
    }
  }
  private onChallenge(f: W.Frame) {
    const ch = W.decodeAuthChallenge(f.body);
    if (!eq(ch.adminPub, this.o.adminPub)) { this.detach("ERR_RELAY_EQUIVOCATION", "challenge names another admin_pub (B29)"); return; }
    if (ch.headSeq < this.hwm.seq) {
      const r = this.prepareTailRecovery(ch.headSeq, ch.headHash);
      if (r === "equivocation") { this.detach("ERR_RELAY_EQUIVOCATION", `challenge head ${ch.headSeq} names another chain hash than ours`); return; }
      if (r !== "ok") { this.detach("ERR_RELAY_ROLLBACK", `challenge head ${ch.headSeq} below high-water mark ${this.hwm.seq}`); return; }
    } else {
      this.tailRecovery = null;
      const known = ch.headSeq > 0n ? this.chainAt.get(ch.headSeq) : undefined;
      if (known && !eq(known, ch.headHash)) { this.detach("ERR_RELAY_EQUIVOCATION", `challenge head ${ch.headSeq} names another chain hash than ours`); return; }
    }
    const me = this.o.me;
    const proofSig = C.authProof(me.seed, this.o.roomId, ch.nonce, ch.curEpoch);
    const anchorSeq = this.tailRecovery?.relaySeq ?? this.head.seq;
    const anchorHash = this.tailRecovery?.relayHash ?? this.head.hash;
    this.sock?.send(W.encodeFrame(W.FT.AUTH_RESPONSE, ch.curEpoch, W.encodeAuthResponse({ certs: me.chain, proofSig, lastEpoch: this.hwm.epoch, lastSeq: anchorSeq, lastHash: anchorHash })));
  }
  private adminCertSubject(pub: Uint8Array) {
    if (eq(pub, this.o.adminPub)) return true;
    for (const c of this.caps.values()) if (c.role === 4 && eq(c.pub, pub) && !this.revoked.has(kh(c.capId))) return true;
    return false;
  }
  addCap(chain: Uint8Array[]): CapInfo | null {
    try {
      const v = C.verifyChain(chain, { roomId: this.o.roomId, adminPub: this.o.adminPub });
      const info: CapInfo = { capId: v.leaf.capId, role: v.role, pub: v.leaf.subjectPub, kxPub: v.leaf.subjectKxPub, chain, certs: v.certs };
      // E-A1 (NEG-23): a cap_id keeps the first chain accepted for it; a different one later is refused
      const had = this.caps.get(kh(v.leaf.capId));
      // P0-5: an ADMIN's renewal of a claimed Edit link (a later expiry, nothing else) replaces the accepted chain;
      // an older one of the same renewals keeps the newer
      if (had && C.isRenewal(had.chain, chain)) { if (v.leaf.expiresAt <= had.certs[0].expiresAt) return had; }
      else if (had && (had.chain.length !== chain.length || had.chain.some((c, i) => !eq(c, chain[i])))) {
        this.o.hooks.alert("ERR_UNAUTHORIZED_WRITER", "a second, different chain for an accepted cap_id (E-A1)", v.leaf.capId);
        return had;
      }
      this.caps.set(kh(v.leaf.capId), info);
      const rep = this.forkReports.get(kh(v.leaf.capId));
      if (rep) {
        this.forkReports.delete(kh(v.leaf.capId));
        const ours = this.chainAt.get(rep.lastSeq);
        if (personWriter(info) && ours && this.chainRevokedAt(info) === undefined && !eq(ours.slice(0, 16), rep.chain16)) this.detach("ERR_RELAY_EQUIVOCATION", `presence from a writer reports a different chain at seq ${rep.lastSeq} (5.8 b)`, v.leaf.capId);
      }
      return info;
    } catch (e) { this.o.hooks.alert("ERR_UNAUTHORIZED_WRITER", `cap chain rejected: ${(e as Error).message}`); return null; }
  }
  /** A cap is revoked when any cert of its chain is (a revoked sponsor ends its agents); a cap whose chain this
   *  device has not seen yet is checked by its own id. */
  capRevoked(capId: Uint8Array): boolean {
    const info = this.caps.get(kh(capId));
    return info ? this.chainRevokedAt(info) !== undefined : this.revoked.has(kh(capId));
  }
  private chainRevokedAt(info: CapInfo): bigint | undefined {
    let at: bigint | undefined;
    // a revoked issuer revokes every cert under it (ADR-08, sponsored agents 2.1); the null arm checks the leaf only
    for (const c of this.o.mutant?.noSponsorCascade ? info.certs.slice(0, 1) : info.certs) { const s = this.revoked.get(kh(c.capId)); if (s !== undefined && (at === undefined || s < at)) at = s; }
    return at;
  }
  private checkHeaderEpoch(e: number) {
    if (e <= this.curEpoch || this.epochAskT) return;
    this.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: this.head.seq, sinceHash: this.head.hash }));
    this.epochAskT = this.o.clock.setTimeout(() => {
      this.epochAskT = null;
      if (this.curEpoch < e) void this.enqueue(() => this.detach("ERR_RELAY_EQUIVOCATION", `header epoch ${e} with no admin-signed EPOCH_ROTATE within 5 s (5.8 c)`));
    }, EPOCH_ASK_MS);
  }

  /** Verify chain link (5.8) then process the entry. */
  async onEntry(e: W.SequencedEntry) {
    // Plan 2 records with seq <= covers_seq: admin signature and prev_record_hash only.
    if (this.ckptPhase && e.seq <= this.ckptPhase.coversSeq) {
      if (e.entryType !== W.FT.EPOCH_ROTATE) return this.detach("ERR_RELAY_EQUIVOCATION", "non-record entry below checkpoint");
      if (this.records.has(new Reader(e.entry.slice(33, 37)).u32())) return;
      await this.applyRecord(e);
      return;
    }
    if (this.ckptPhase) {
      if (!eq(e.prevChainHash, this.ckptPhase.coversChainHash)) return this.detach("ERR_RELAY_EQUIVOCATION", "first entry after checkpoint does not link to covers_chain_hash");
      if (this.ckptPhase.coversSeq > this.head.seq) { this.head = { seq: this.ckptPhase.coversSeq, hash: this.ckptPhase.coversChainHash }; this.chainAt.set(this.head.seq, this.head.hash); this.contStart = this.head.seq + 1n; }
      this.ckptPhase = null;
    }
    if (e.seq <= this.head.seq) {
      const known = this.chainAt.get(e.seq);
      if (known && !eq(known, e.chainHash)) return this.detach("ERR_RELAY_EQUIVOCATION", `entry ${e.seq} differs from the verified chain`);
      return; // duplicate delivery
    }
    if (e.seq !== this.head.seq + 1n) {
      // a gap: ask once per head; the reply's OP_BATCH fills it and its SYNC_DONE re-arms (a burst behind a gap would
      // otherwise send one SYNC_REQ per entry and replay the tail once per request)
      if (this.gapAsk !== this.head.seq) { this.gapAsk = this.head.seq; this.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: this.head.seq, sinceHash: this.head.hash })); }
      return;
    }
    if (!eq(e.prevChainHash, this.head.hash)) return this.detach("ERR_RELAY_EQUIVOCATION", `entry ${e.seq} prev_chain_hash does not match our chain head (NEG-03)`);
    const ch = C.chainHash(this.head.hash, e.seq, e.epoch, e.entryType, e.entry);
    if (!eq(ch, e.chainHash)) return this.detach("ERR_RELAY_EQUIVOCATION", `entry ${e.seq} chain_hash does not recompute`);
    { const known = this.chainAt.get(e.seq); if (known && !eq(known, ch)) return this.detach("ERR_RELAY_EQUIVOCATION", `entry ${e.seq} differs from our stored high-water mark`); }
    this.rememberTailEntry(e);
    this.head = { seq: e.seq, hash: ch }; this.chainAt.set(e.seq, ch); { const oh = kh(C.sha256(e.entry)); this.entryHashes.set(oh, e.seq); this.seqHash.set(e.seq, oh); }
    if (e.entryType === W.FT.EPOCH_ROTATE) { await this.applyRecord(e); this.rotatedSinceCkpt = true; }
    else if (e.entryType === W.FT.OP_DELTA || e.entryType === W.FT.OP_COMMENT) { this.tailBytes += e.entry.length; await this.applyOp(e); }
    if (this.deferredAttest) await this.checkDeferred();
    const held = this.ownHold.get(this.head.seq + 1n);
    if (held) { this.ownHold.delete(this.head.seq + 1n); }
  }
  private async afterBatch() { await this.saveHwm(); this.maybeElect(); }
  /** frames delivered by the socket and not yet taken up by the queue */
  private framesQueued = 0;
  /** live OP_FANOUT entries handed to the engine since the last flush (the queue still held frames behind them) */
  private liveRunOpen = false;
  private async closeLiveRun() { this.liveRunOpen = false; this.o.hooks.flush?.(); await this.afterBatch(); }

  private async applyOp(e: W.SequencedEntry) {
    let op: W.ClientOpBody;
    try { op = W.decodeClientOp(e.entry); } catch { this.o.hooks.alert("ERR_BAD_FRAME", `entry ${e.seq} undecodable`); return; }
    const info = this.caps.get(kh(op.capId));
    if (!info) { this.o.hooks.alert("ERR_UNAUTHORIZED_WRITER", `entry ${e.seq}: no resolvable chain`, op.capId); return; }
    const need = e.entryType === W.FT.OP_DELTA ? 3 : 2;
    if (info.role < need) { this.o.hooks.alert("ERR_UNAUTHORIZED_WRITER", `entry ${e.seq}: role ${info.role}`, op.capId); return; }
    const rAt = this.chainRevokedAt(info);
    if (rAt !== undefined && e.seq > rAt) { this.o.hooks.alert("ERR_UNAUTHORIZED_WRITER", `entry ${e.seq}: authored by a cap revoked at seq ${rAt} (ADR-08)`, op.capId); return; }
    if (info.certs[0].minEpoch > e.epoch) { this.o.hooks.alert("ERR_UNAUTHORIZED_WRITER", `entry ${e.seq}: below min_epoch`, op.capId); return; }
    for (const c of info.certs) if (c.expiresAt !== 0n && e.tsMs >= c.expiresAt * 1000n) { this.o.hooks.alert("ERR_UNAUTHORIZED_WRITER", `entry ${e.seq}: expired cert`, op.capId); return; }
    // 5.7 order: chain and role, then sig, before any parent or equivocation check touches state (design-gate C32)
    try { op = C.verifyOpSig(e.entry, e.entryType, this.o.roomId, e.epoch, info.pub); }
    catch (err) { this.o.hooks.alert("ERR_SIG_INVALID", `entry ${e.seq}: ${(err as Error).message}`, op.capId); return; }
    if (!C.checkParents(op.parents)) { this.o.hooks.alert("ERR_BAD_PARENTS", `entry ${e.seq}: parents not strictly ascending`, op.capId); return; }
    // Chain binding (5.8 b, signed): the author's head attestation inside the op. Where it names a seq our chain
    // already covers, the first 16 bytes of the chain hash must match ours; a mismatch is the relay (or the author)
    // showing different logs to different members, so this client detaches rather than merge a fork.
    if (op.lastSeq > 0n && op.lastSeq <= this.head.seq) {
      const ours = this.chainAt.get(op.lastSeq);
      if (ours && !eq(ours.slice(0, 16), op.chain16)) return this.detach("ERR_RELAY_EQUIVOCATION", `entry ${e.seq} binds a different chain at seq ${op.lastSeq} (5.8 b)`, op.capId);
    }
    // Equivocation (a): a parent that names no op in our chain, counted only over a continuous verified range that
    // covers every seq the parent could occupy (5.8): from seq 1, or from a checkpoint (or restart point) at or below
    // the parent of the author's previous op seen by this client. An author's head only grows, but ops it sends before
    // an ack share one parent, so that parent (not the previous op itself) is the lower bound. Else unverifiable-pruned (B4).
    const floor = this.authorPrev.get(kh(op.capId));
    if (this.contStart === 1n || (floor !== undefined && floor >= this.contStart)) for (const p of op.parents) {
      const s = this.entryHashes.get(kh(p));
      if (s === undefined || s >= e.seq) return this.detach("ERR_RELAY_EQUIVOCATION", `entry ${e.seq} names a parent outside our chain (5.8 a)`, op.capId);
    }
    { let m: bigint | undefined; for (const p of op.parents) { const s = this.entryHashes.get(kh(p)); if (s !== undefined && (m === undefined || s > m)) m = s; } if (m !== undefined && m >= (floor ?? 0n)) this.authorPrev.set(kh(op.capId), m); }
    const keys = this.keys(e.epoch);
    if (!keys) { this.undecrypted.push(e); return; }
    await this.openAndApply(e, op, info, keys);
  }
  private async openAndApply(e: W.SequencedEntry, op: W.ClientOpBody, info: CapInfo, keys: C.EpochKeys) {
    let r: ReturnType<typeof C.openOp>;
    try { if (keys.epoch !== e.epoch) throw new Error("epoch keys mismatch"); r = C.openOpSigned(op, e.entryType, this.o.roomId, keys); }
    catch (err) { const code = (err as { alert?: string }).alert ?? "ERR_SIG_INVALID"; this.o.hooks.alert(code === "ERR_AEAD" ? "ERR_COMMIT_MISMATCH" : code, `entry ${e.seq}: ${(err as Error).message}`, op.capId); return; }
    const oh = kh(C.sha256(e.entry));
    if (this.quarantined.has(oh)) return;
    // G0b (2.4, E-A9 B10): OP_DELTA carries kind 1 or 2, OP_COMMENT only kind 2; a proposal never targets the index or
    // policy doc. Rejected entries are not imported and not confirmed.
    if ((e.entryType === W.FT.OP_DELTA && r.kind !== 1 && r.kind !== 2) || (e.entryType === W.FT.OP_COMMENT && r.kind !== 2) || (r.kind === 2 && r.docId.length === 16 && r.docId.subarray(0, 15).every((b) => b === 0) && r.docId[15] <= 1)) {
      this.o.hooks.alert("ERR_UNAUTHORIZED_WRITER", `entry ${e.seq}: kind ${r.kind} not allowed here (G0b)`, op.capId); return;
    }
    let endVV: Map<string, number> | undefined, spans: Array<{ peer: bigint; from: number; to: number }> | undefined, meta: ReturnType<typeof decodeImportBlobMeta> | undefined;
    if (r.kind === 1) {
      if (r.update.length > W.OP_BODY_MAX) { this.quarantine(oh, op.capId, "update over 1,049,600 B"); return; }
      try {
        // the header decode reads remote bytes: it runs in a watched window too (4.3 item 5, design-gate C14)
        // with its body checksum: a damaged update is quarantined here on every device, before it counts in
        // confirmed_vv, not later by whichever device imports it (design-gate C33, U1 on ea43c53; ~1 ms per 900 KB)
        const m = this.o.hooks.watched ? this.o.hooks.watched(oh, () => decodeImportBlobMeta(r.update, true), op.capId) : decodeImportBlobMeta(r.update, true);
        const bad = guardImportMeta(m, r.update.length);
        if (bad) { this.quarantine(oh, op.capId, bad); return; }
        endVV = m.partialEndVersionVector.toJSON();
        spans = metaSpans(m); meta = m;
        if (!this.o.hooks.judges) this.advanceConfirmed(r.docId, endVV, e.seq);
      } catch (err) { if (err instanceof WebAssembly.RuntimeError) return; this.quarantine(oh, op.capId, "update metadata undecodable"); return; }   // a trap: reported by the window, the Worker is replaced (C15)
    }
    const vv = endVV, confirm = this.o.hooks.judges && vv ? () => this.advanceConfirmed(r.docId, vv, e.seq) : undefined;
    try { await this.o.hooks.apply({ docId: r.docId, kind: r.kind, update: r.update, capId: op.capId, seq: e.seq, checkpoint: false, replay: e.seq <= this.replayTo, ...(e.tsMs > 0n ? { tsMs: Number(e.tsMs) } : {}), opHash: oh, catchup: this.state === "catching-up", endVV, spans, meta, author: info, confirm }); }
    catch (err) { if (err instanceof WebAssembly.RuntimeError) return; this.quarantine(oh, op.capId, `import failed: ${(err as Error).message}`); }   // a trap: the window reports it (C12)
  }
  private advanceConfirmed(docId: Uint8Array, endVV: Map<string, number>, seq: bigint) {
    const d = kh(docId), vv = this.confirmed.get(d);
    let nv: VV | null = null;
    for (const [p, c] of endVV) {
      const pb = BigInt(p), was = vv ? vvGet(vv, pb) : nv ? vvGet(nv, pb) : 0;
      // logged even when it raises nothing: entries confirm out of seq order (an own ack ahead of buffered remote
      // entries, a buffered run grouped by doc), and a later-seq raise may hide this one (design-gate R1)
      if (c > 0) this.confLog.push({ seq, d, p: pb, c, prev: was });
      if (was >= c) continue;
      if (vv) vvSet(vv, pb, c); else if (nv) vvSet(nv, pb, c); else nv = [pb, c];
    }
    if (!vv && nv) this.confirmed.set(d, nv);              // no empty entry: confirmedAt drops them, n_docs counts them (C23)
    if (this.confLog.length > 4096 && this.confLog[0].seq <= this.coversSeq) {
      let i = 0; while (i < this.confLog.length && this.confLog[i].seq <= this.coversSeq) i++;
      this.confLog.splice(0, i); if (this.confFloor < this.coversSeq) this.confFloor = this.coversSeq;
    }
  }
  /** undo log of confirmed_vv raises above the active covers_seq, so an attester rebuilds confirmed_vv at exactly the
   *  header's covers_seq (5.11 B22) when its own head has already moved past it (a burst of later entries) */
  private confLog: Array<{ seq: bigint; d: string; p: bigint; c: number; prev: number }> = [];
  /** the lowest seq confirmedAt rebuilds exactly: below it the log was trimmed, or the map came from a restart or a
   *  checkpoint join without the entries before it (design-gate U3) */
  private confFloor = 0n;
  /** confirmed_vv over exactly the entries with seq <= `seq` (5.11 B22). Each logged (doc, peer) counter is rebuilt
   *  as the max of its value before the log and every logged counter at or below `seq`, so the log's order does not
   *  matter (design-gate R1). Exact for seq >= confFloor. */
  confirmedAt(seq: bigint): Map<string, VV> {
    const m = new Map<string, VV>(); for (const [d, vv] of this.confirmed) m.set(d, vv.slice());
    const keys = new Map<string, { d: string; p: bigint; v: number; late: boolean }>();
    for (const x of this.confLog) {
      const k = `${x.d}:${x.p}`; let r = keys.get(k);
      if (!r) { r = { d: x.d, p: x.p, v: x.prev, late: false }; keys.set(k, r); }
      if (x.seq <= seq) { if (x.c > r.v) r.v = x.c; } else r.late = true;
    }
    for (const r of keys.values()) {
      if (!r.late) continue;
      const vv = m.get(r.d); if (!vv) continue;
      if (r.v === 0) vvDel(vv, r.p); else vvSet(vv, r.p, r.v);
      if (!vv.length) m.delete(r.d);
    }
    return m;
  }
  /** An accepted entry's update was dropped later (a cold doc's queued update failing the import guard at hydration,
   *  design-gate R3): its raises leave confirmed_vv, as on a device that had the doc hot and never confirmed it. When
   *  the entry is below the log floor the map cannot be rebuilt exactly: it is marked approximate (no verdicts). */
  unconfirm(docId: Uint8Array, opHashHex: string) {
    const seq = this.entryHashes.get(opHashHex), d = kh(docId);
    if (seq === undefined || seq <= this.confFloor) { this.confirmedApprox = true; return; }
    const keys = new Map<bigint, number>();
    for (const x of this.confLog) if (x.d === d && !keys.has(x.p)) keys.set(x.p, x.prev);
    let hit = false;
    this.confLog = this.confLog.filter((x) => { const drop = x.d === d && x.seq === seq; if (drop) hit = true; return !drop; });
    if (!hit) return;
    // the remaining entries' prev is rebuilt from each key's base: the first one's prev is what confirmedAt starts from,
    // and it may be the dropped counter (design-gate C23 on 93fbc8c: confirmedAt resurrected it)
    const run = new Map(keys);
    for (const x of this.confLog) if (x.d === d) { const v = run.get(x.p)!; x.prev = v; if (x.c > v) run.set(x.p, x.c); }
    const vv = this.confirmed.get(d); if (!vv) return;
    for (const [p, v] of run) { if (v === 0) vvDel(vv, p); else vvSet(vv, p, v); }
    if (!vv.length) this.confirmed.delete(d);
  }
  quarantine(opHashHex: string, capId: Uint8Array | null, detail: string) {
    this.quarantined.add(opHashHex);
    void this.storeOp(() => this.o.store.put("quarantine", this.roomB64u, cat(...[...this.quarantined].map((x) => unhex(x))))).catch(() => undefined);
    this.o.hooks.alert("ERR_DECODE_QUARANTINED", detail, capId ?? undefined);
  }
  /** Op hash (hex) of a sequenced entry, as quarantined. */
  static opHash(entry: Uint8Array) { return kh(C.sha256(entry)); }
  /** The chain point persisted docs cover; written by the engine after a docs snapshot. */
  async saveApplied(p: { seq: bigint; hash: Uint8Array }) {
    // the map saved is confirmed_vv at exactly p.seq (design-gate U3): a restart replays only the entries after it
    const rec = cat(u64(p.seq), p.hash, this.encodeConfirmed(this.confirmedAt(p.seq), this.confirmedApprox || p.seq < this.confFloor));
    await this.storeOp(() => this.o.store.put("applied", this.roomB64u, rec));
  }
  /** confirmed_vv rides with the applied point (reader 4): entries replayed after it only raise counters (max), so the
   *  map taken at persist time (at or past the point) stays exact after the replay */
  private encodeConfirmed(m: Map<string, VV>, approx: boolean): Uint8Array {
    const parts: Uint8Array[] = [new Uint8Array([approx ? 1 : 0]), u32(m.size)];
    for (const [d, vv] of m) { parts.push(unhex(d), u32(vv.length / 2)); for (let i = 0; i < vv.length; i += 2) parts.push(u64(vv[i]), u32(vv[i + 1] as number)); }
    return cat(...parts);
  }
  private decodeConfirmed(r: Reader) {
    try {
      const approx = r.u8() === 1, n = r.u32(), m = new Map<string, VV>();
      for (let i = 0; i < n; i++) { const d = kh(r.bytes(16)), k = r.u32(), vv: VV = []; for (let j = 0; j < k; j++) vvSet(vv, r.u64(), r.u32()); m.set(d, vv.slice()); }
      this.confirmed = m; this.confirmedApprox = approx;
    } catch { this.confirmed.clear(); this.confirmedApprox = true; }
  }

  private async applyRecord(e: W.SequencedEntry) {
    let rec: W.EpochRecord;
    try { rec = C.verifyEpochRecord(e.entry); } catch (err) { return this.detach("ERR_RELAY_EQUIVOCATION", `epoch record at ${e.seq}: ${(err as Error).message}`); }
    if (!eq(rec.roomId, this.o.roomId) || !this.adminCertSubject(rec.issuerPub)) return this.detach("ERR_RELAY_EQUIVOCATION", `epoch record at ${e.seq}: issuer is not an admin`);
    if (rec.epochKeySource !== 1) return this.detach("ERR_RELAY_EQUIVOCATION", "unsupported epoch_key_source");
    // plain 2: the record chain has a persisted tip; a record above it must be tip + 1 naming the tip's hash (a withheld
    // record, and its revocations, is a gap); one at or below it was chained before a restart and is replayed as is
    if (rec.newEpoch > this.recTip) {
      if (rec.newEpoch !== this.recTip + 1) return this.detach("ERR_RELAY_EQUIVOCATION", `epoch record ${rec.newEpoch} after ${this.recTip}: a record was withheld`);
      if (!eq(rec.prevRecordHash, this.recTip === 0 ? zeros(32) : this.lastRecordHash)) return this.detach("ERR_RELAY_EQUIVOCATION", "prev_record_hash mismatch");
      this.lastRecordHash = C.sha256(e.entry); this.recTip = rec.newEpoch;
      await this.storeOp(() => this.o.store.put("rectip", this.roomB64u, cat(u32(this.recTip), this.lastRecordHash))).catch(() => undefined);
    }
    this.records.set(rec.newEpoch, rec);
    for (const id of rec.revoked) if (!this.revoked.has(kh(id))) this.revoked.set(kh(id), e.seq);
    const advanced = rec.newEpoch > this.curEpoch;
    this.curEpoch = Math.max(this.curEpoch, rec.newEpoch);
    if (this.rotWaiter && eq(this.rotWaiter.body, e.entry)) { const w = this.rotWaiter; this.rotWaiter = null; this.sent.delete(kh(zeros(16))); queueMicrotask(() => w.res()); }
    const mine = rec.wraps.find((w) => eq(w.capId, this.o.me.capId));
    if (mine && !this.o.keyring.has(rec.newEpoch)) {
      try { this.o.keyring.set(rec.newEpoch, C.openWrap(this.o.roomId, rec.newEpoch, mine, this.o.me.kxPriv)); }
      catch (err) { this.o.hooks.alert("ERR_COMMIT_MISMATCH", `own wrap failed: ${(err as Error).message}`); }
    }
    if (rec.revoked.some((id) => eq(id, this.o.me.capId) || this.o.me.chain.some((c) => eq(W.decodeCapCert(c).capId, id)))) {
      this.o.hooks.alert("REVOKED", "this device's capability was revoked"); this.state = "detached"; this.o.hooks.status(); return;
    }
    await this.walkKeys();
    if (advanced) this.o.hooks.status();
  }
  /** prev_key_box walk back (ADR-12), then retry entries waiting for a key. */
  private async walkKeys() {
    let changed = true;
    while (changed) {
      changed = false;
      for (const [e, rec] of this.records) {
        const k = this.o.keyring.get(e);
        if (k && !this.o.keyring.has(e - 1) && e >= 1) {
          try { this.o.keyring.set(e - 1, C.openPrevKey(this.o.roomId, e, C.epochKeys(k, this.o.roomId, e).K_meta, rec.prevKeyBox)); changed = true; } catch { /* stays unknown */ }
        }
      }
    }
    if (this.undecrypted.length) {
      const wait = this.undecrypted; this.undecrypted = [];
      for (const e of wait) {
        const op = W.decodeClientOp(e.entry); const info = this.caps.get(kh(op.capId)); const keys = this.keys(e.epoch);
        if (!info) continue; if (!keys) { this.undecrypted.push(e); continue; }
        await this.openAndApply(e, op, info, keys);
      }
    }
    await this.flushOutbox();
  }

  private async onAck(f: W.Frame) {
    const a = W.decodeOpAck(f.body);
    this.quotaAlerted = false;
    if (this.tailRecovery) {
      const r = this.tailRecovery;
      const expected = r.entries[r.next];
      if (expected) {
        const op = W.decodeClientOp(expected.entry);
        if (!eq(op.opId, a.opId)) return;
        if (a.seq !== expected.seq || !eq(a.chainHash, expected.chainHash)) return this.detach("ERR_RELAY_EQUIVOCATION", `tail repair entry ${expected.seq} landed at ${a.seq} with another chain hash`);
        r.next++;
        if (r.next >= r.entries.length) await this.finishTailRecovery();
        return;
      }
    }
    const s = this.sent.get(kh(a.opId));
    if (!s) return;
    this.sent.delete(kh(a.opId));
    {   // C6: the seq of this device's last acknowledged entry, per doc ("" = any doc)
      const own = this.outbox.find((p) => eq(p.opId, a.opId));
      const keys = own && own.ftype === W.FT.OP_DELTA && own.plain.length >= 16 ? ["", kh(own.plain.subarray(0, 16))] : [""];
      for (const d of keys) if ((this.ownAckSeq.get(d) ?? -1n) < a.seq) this.ownAckSeq.set(d, a.seq);
    }
    if (a.seq === this.head.seq + 1n) {
      const bodyHash = s.opHash ?? C.sha256(s.body);
      const ch = C.chainHashOf(this.head.hash, a.seq, s.epoch, s.ftype, bodyHash);
      if (!eq(ch, a.chainHash)) return this.detach("ERR_RELAY_EQUIVOCATION", "OP_ACK chain hash does not recompute");
      this.rememberTailEntry({ seq: a.seq, prevChainHash: this.head.hash, chainHash: ch, tsMs: 0n, entryType: s.ftype, epoch: s.epoch, entry: s.body });
      this.head = { seq: a.seq, hash: ch }; this.chainAt.set(a.seq, ch); { const oh = kh(bodyHash); this.entryHashes.set(oh, a.seq); this.seqHash.set(a.seq, oh); }
      if (s.ftype === W.FT.EPOCH_ROTATE) { await this.applyRecord({ seq: a.seq, prevChainHash: zeros(32), chainHash: ch, tsMs: 0n, entryType: s.ftype, epoch: s.epoch, entry: s.body }); this.rotatedSinceCkpt = true; }
      else {
        this.tailBytes += s.body.length;
        // own acknowledged edits count in confirmed_vv like everyone else's (E-A9 B14, own-entry half): without it the
        // committer's keyed_state_digest leaves out its own ops and every live attester disputes an honest checkpoint
        const own = this.outbox.find((p) => eq(p.opId, a.opId));
        if (own && own.plain.length > 17 && own.plain[16] === 1) {
          // the header is decoded once here and handed to judgeOwn (its attribution ledger reads the same spans)
          let st: Map<string, number> | undefined, en: Map<string, number> | undefined;
          if (own.meta) { st = own.meta.start; en = own.meta.end; }   // a local commit's span, known at submit
          else try { const m = decodeImportBlobMeta(own.plain.subarray(17), false); st = m.partialStartVersionVector.toJSON(); en = m.partialEndVersionVector.toJSON(); } catch { /* not a Loro update: nothing to count */ }
          const spans = st && en ? [...en].flatMap(([p, e]) => { const f = st.get(p) ?? 0; return e > f ? [{ peer: BigInt(p), from: f, to: e }] : []; }) : undefined;
          if ((!this.o.hooks.judgeOwn || this.o.hooks.judgeOwn(own.plain.subarray(0, 16), 1, own.plain.subarray(17), a.seq, spans)) && en) this.advanceConfirmed(own.plain.subarray(0, 16), en, a.seq);
        }
      }
      if (this.deferredAttest) await this.checkDeferred();
      await this.saveHwm();
    } else if (a.seq > this.head.seq + 1n) {
      this.ownHold.set(a.seq, s);
      this.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: this.head.seq, sinceHash: this.head.hash }));
    }
    const i = this.outbox.findIndex((p) => eq(p.opId, a.opId));
    if (i >= 0) { const [gone] = this.outbox.splice(i, 1); await this.saveOutbox(); await this.storeOp(() => this.o.store.del("outbox-e", this.entryKey(gone.opId))); if (!this.outbox.length) { this.o.hooks.drained?.(); this.notifyDrained(); } }
    this.maybeElect();
  }
  private async onError(f: W.Frame) {
    const er = W.decodeError(f.body);
    if (this.rotWaiter && f.requestId === this.rotWaiter.reqId) {
      const w = this.rotWaiter; this.rotWaiter = null; this.sent.delete(kh(zeros(16)));
      w.rej(Object.assign(new Error(`rotate refused: RELAY_ERROR_${er.code} ${er.msg}`), { code: er.code })); return;
    }
    if (this.commitInflight && f.requestId === this.commitReqId) {
      // CAS lost (5.11: "the relay's CAS resolves the rest"): another commit won or our view was stale. Refresh and
      // let the trigger re-run once after catch-up; the winner's CHECKPOINT_STATUS clears the trigger.
      this.commitInflight = false; this.pendingCommit = null;
      if (er.code === 6 || er.code === 8) { if (this.casLostAt !== this.head.seq) this.casRetried = false; this.casLostAt = this.head.seq; this.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: this.head.seq, sinceHash: this.head.hash })); return; }
    }
    if (er.code === 4) {   // RATE_LIMITED dropped a frame: resend every unacked op byte-identical (same op_id; relay dedups,
      // and an op it did sequence acks with the chain hash of the bytes we keep here)
      for (const [k, v] of this.sent) if (k !== kh(zeros(16))) v.retry = true;
      this.opTok = 0; this.schedulePace(RATE_RETRY_MS); return;
    }
    if (er.code === 8) { this.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: this.head.seq, sinceHash: this.head.hash })); return; }
    if (er.code === 10) { this.o.hooks.alert("ANCHOR_PRUNED", er.msg); this.detach("ANCHOR_PRUNED", "relay pruned past our anchor; rejoin as a disk peer (4.6)"); return; }
    if (er.code === 7) { this.o.hooks.alert("REVOKED", er.msg); this.state = "detached"; this.o.hooks.status(); return; }
    // E-A9 B12: ERROR 2 (key rejected at AUTH) detaches; no reconnect spin
    if (er.code === 2) { this.detach("KEY_REJECTED", `relay rejected our key: ${er.msg}`); return; }
    // P1-9: a room the relay does not hold, or a wire version it does not speak, never comes back by reconnecting
    if (er.code === 9) { this.detach("ROOM_NOT_FOUND", er.msg); return; }
    if (er.code === 11) { this.detach("UNSUPPORTED_VERSION", er.msg); return; }
    // room storage full: one alert until an op is sequenced again; the refused ops stay in the outbox
    if (er.code === 12) { if (!this.quotaAlerted) { this.quotaAlerted = true; this.o.hooks.alert("QUOTA_EXCEEDED", er.msg); } return; }
    this.o.hooks.alert(`RELAY_ERROR_${er.code}`, er.msg);
  }

  // ---------- outbound ops ----------
  /** Queue a ClientOp plaintext: stored before send (4.4), sent when live. */
  private submitting = new Set<Promise<unknown>>();
  /** Resolves when every op submitted so far is in StorePort (entry and outbox list). */
  async settled(): Promise<void> { while (this.submitting.size) await Promise.allSettled([...this.submitting]); }
  submit(plain: Uint8Array, ftype: number = W.FT.OP_DELTA, meta?: Pending["meta"]): Promise<Uint8Array> {
    const p = this.submitInner(plain, ftype, meta); this.submitting.add(p);
    void p.then(() => this.submitting.delete(p), () => this.submitting.delete(p));
    return p;
  }
  private async submitInner(plain: Uint8Array, ftype: number, meta?: Pending["meta"]): Promise<Uint8Array> {
    const opId = new Uint8Array(16); this.o.random.fill(opId);
    if (isZero(opId)) { const t = C.sha256(cat(plain, u64(BigInt(this.o.clock.now())), u32(this.outbox.length), u32(this.o.hedger.ctr))); opId.set(t.slice(0, 16)); }
    const p: Pending = { opId, ftype, plain, stored: false, meta };
    this.outbox.push(p);
    await this.storeOp(() => this.o.store.put("outbox-e", this.entryKey(opId), cat(Uint8Array.of(ftype), plain)));
    p.stored = true;
    await this.saveOutbox();
    void this.enqueue(() => this.flushOutbox());
    return opId;
  }
  private parents(): Uint8Array[] {
    const h = this.head.seq > 0n ? this.seqHash.get(this.head.seq) : undefined;
    return h ? [unhex(h)] : [];
  }
  /**
   * Runs of queued ops that never left this device (no send on any socket) and update the same doc merge into one
   * op, so a burst costs one signature and one bucket token instead of one per keystroke (5.1 pacing, 4.4 outbox:
   * the merged entry is stored before the parts are dropped).
   */
  private async coalesceOutbox() {
    const hooks = this.o.hooks; if (!hooks.coalesce || this.outbox.length < 2) return;
    const unsent = (p: Pending) => p.stored !== false && p.ftype === W.FT.OP_DELTA && p.plain.length > 17 && p.plain[16] === 1 && !p.everSent && !this.sent.has(kh(p.opId));
    let changed = false;
    for (let i = 0; i < this.outbox.length; i++) {
      const a = this.outbox[i]; if (!unsent(a)) continue;
      let j = i + 1, bytes = a.plain.length - 17;
      while (j < this.outbox.length) {
        const b = this.outbox[j];
        if (!unsent(b) || !eq(b.plain.subarray(0, 16), a.plain.subarray(0, 16)) || bytes + b.plain.length - 17 > MERGE_INPUT_MAX) break;
        bytes += b.plain.length - 17; j++;
      }
      if (j - i < 2) continue;
      const run = this.outbox.slice(i, j);
      const u = hooks.coalesce(a.plain.slice(0, 16), run.map((p) => p.plain.subarray(17)));
      if (!u) continue;
      const opId = new Uint8Array(16); this.o.random.fill(opId);
      if (isZero(opId)) opId.set(C.sha256(cat(u, u64(BigInt(this.o.clock.now())), u32(i), u32(this.o.hedger.ctr))).slice(0, 16));
      const merged: Pending = { opId, ftype: W.FT.OP_DELTA, plain: C.opPlain(a.plain.slice(0, 16), 1, u) };
      await this.storeOp(() => this.o.store.put("outbox-e", this.entryKey(opId), cat(Uint8Array.of(merged.ftype), merged.plain)));
      this.outbox.splice(i, j - i, merged); changed = true;
      for (const p of run) await this.storeOp(() => this.o.store.del("outbox-e", this.entryKey(p.opId))).catch(() => undefined);
      this.stats.coalesced += run.length - 1;
    }
    if (changed) await this.saveOutbox();
  }
  /** C6: per doc (hex; "" = any doc) the seq of this device's last acknowledged entry */
  ownAckSeq = new Map<string, bigint>();
  /** C6: the chain point (seq, chain hash) of this device's last acknowledged entry to any of these docs (hex; all:
   *  undefined), once our verified chain has reached it; null when there is none or the chain is not there yet */
  ownAckPoint(docHexes?: string[]): { seq: bigint; hash: Uint8Array } | null {
    let seq = -1n;
    for (const d of docHexes ?? [""]) { const s = this.ownAckSeq.get(d); if (s !== undefined && s > seq) seq = s; }
    if (seq < 0n) return null;
    const hash = this.chainAt.get(seq);
    return hash ? { seq, hash } : null;
  }
  /** Send what the outbox holds now (after a hold such as a pause ends, C19). */
  kick() { void this.enqueue(() => this.flushOutbox()); }
  private async flushOutbox() {
    if (this.state !== "live" || !this.sock?.open) return;
    if (this.o.hooks.holdOutbox?.()) return;              // C19: a paused agent's queued ops wait for the resume
    const keys = this.keys(this.curEpoch);
    if (!keys) return;
    await this.coalesceOutbox();
    const parents = this.parents();
    this.refillTok();
    for (const p of this.outbox) {
      const prior = this.sent.get(kh(p.opId));
      if (prior && prior.epoch === this.curEpoch && !prior.retry) continue;
      if (this.opTok < 1) { this.schedulePace(Math.ceil((1 - this.opTok) * 1000 / OP_RATE) + 1); return; }
      this.opTok -= 1;
      if (prior && prior.epoch === this.curEpoch) { prior.retry = false; this.send(prior.ftype, prior.body, prior.epoch); continue; }
      const b = C.buildOp({ ftype: p.ftype, roomId: this.o.roomId, keys, authorSeed: this.o.me.seed, capId: this.o.me.capId, lastSeq: this.head.seq, chain16: this.head.hash.slice(0, 16), parents, opId: p.opId, plain: p.plain, hedger: this.o.hedger });
      this.sent.set(kh(p.opId), { body: b.body, ftype: p.ftype, epoch: this.curEpoch, opHash: b.opHash }); p.everSent = true;
      this.send(p.ftype, b.body, this.curEpoch);
    }
  }
  /** Kind-1 ops of one doc that never left this device (no socket ever had them), in outbox order. */
  unsentFor(docId: Uint8Array): Array<{ opId: Uint8Array; update: Uint8Array }> {
    return this.outbox.filter((p) => !p.everSent && p.stored !== false && p.ftype === W.FT.OP_DELTA && p.plain.length > 17 && p.plain[16] === 1 && eq(p.plain.subarray(0, 16), docId)).map((p) => ({ opId: p.opId, update: p.plain.subarray(17) }));
  }
  /** Remove never-sent ops from the outbox and the store (redundant offline ingest batches, SPEC 6.6). */
  async dropUnsent(opIds: Uint8Array[]) {
    const gone = this.outbox.filter((p) => !p.everSent && opIds.some((o) => eq(o, p.opId)));
    if (!gone.length) return;
    this.outbox = this.outbox.filter((p) => !gone.includes(p));
    await this.saveOutbox();
    for (const p of gone) await this.storeOp(() => this.o.store.del("outbox-e", this.entryKey(p.opId))).catch(() => undefined);
  }
  /** Re-send everything unacked (after reconnect into a newer epoch, B19). */
  resendAll() { this.sent.clear(); void this.enqueue(() => this.flushOutbox()); }
  /** EPOCH_ROTATE; resolves once the record is in our verified chain, rejects on the relay's ERROR or a lost socket. */
  rotate(record: Uint8Array, newEpoch: number): Promise<void> {
    if (this.state !== "live" || !this.sock?.open) return Promise.reject(new Error("rotate needs a live connection"));
    if (this.rotWaiter) return Promise.reject(new Error("a rotation is already in flight"));
    return new Promise((res, rej) => {
      this.sent.set(kh(zeros(16)), { body: record, ftype: W.FT.EPOCH_ROTATE, epoch: newEpoch });
      const reqId = this.send(W.FT.EPOCH_ROTATE, record, newEpoch);
      this.rotWaiter = { body: record, reqId, res, rej };
    });
  }
  private rotWaiter: { body: Uint8Array; reqId: number; res: () => void; rej: (e: Error) => void } | null = null;
  /** CAP_QUERY; resolves when the relay's CAP_CERTS reply has been processed (FIFO), or from cache when offline. */
  queryCaps(ids: Uint8Array[]): Promise<CapInfo[]> {
    const pick = () => [...this.caps.values()].filter((c) => this.chainRevokedAt(c) === undefined && (ids.length === 0 || ids.some((i) => eq(i, c.capId))));
    if (!this.sock || this.state === "offline" || this.state === "detached") return Promise.resolve(pick());
    return new Promise((res) => {
      const f = () => res(pick());
      this.capWait(this.send(W.FT.CAP_QUERY, W.encodeCapQuery(ids)), f);
    });
  }

  // ---------- presence and stamps ----------
  sendPresence(p: W.PresencePlain, now = false) {   // now: a leave goes out at once, past the rate bucket
    const keys = this.keys(this.curEpoch); if (!keys || this.state !== "live") return;
    this.refillTok();
    if (now) { this.presPending = null; if (this.presT) { this.o.clock.clearTimeout(this.presT); this.presT = null; } }
    else if (this.ephTok < 1) {   // over the bucket: keep only the newest presence and send it when a token is back
      this.presPending = p;
      if (!this.presT) this.presT = this.o.clock.setTimeout(() => { this.presT = null; const q = this.presPending; this.presPending = null; if (q) this.sendPresence(q); }, Math.ceil((1 - this.ephTok) * 1000 / EPH_RATE) + 1);
      return;
    }
    this.ephTok = Math.max(0, this.ephTok - 1);
    this.presPending = null;   // this frame is newer than any held one: the held one must not follow it
    p.lastSeq = this.head.seq; p.chain16 = this.head.hash.slice(0, 16);
    this.send(W.FT.EPHEMERAL, C.sealEphemeral(keys, this.o.roomId, this.o.me.capId, W.encodePresencePlain(p), this.o.hedger));
  }
  private onEphemeral(f: W.Frame) {
    this.checkHeaderEpoch(f.epoch);
    // reader 7: presence under a superseded epoch key is dropped (after a revocation only revoked caps and replays
    // still hold that key), and so is presence from a cap whose chain holds a revoked cert (ADR-08)
    if (f.epoch < this.curEpoch) return;
    const keys = this.keys(f.epoch); if (!keys) return;
    let r: { capId: Uint8Array; plain: Uint8Array };
    try { r = C.openEphemeral(keys, this.o.roomId, f.body); } catch { return; }
    let p: W.PresencePlain; try { p = W.decodePresencePlain(r.plain); } catch { return; }
    const info = this.caps.get(kh(r.capId));
    if (info && this.chainRevokedAt(info) !== undefined) return;
    const role = info?.role ?? 0;
    this.online.set(kh(r.capId), this.o.clock.now());
    // (b): only WRITE or ADMIN presence can report a forked chain (B5, NEG-08). A cap with no entry yet has no
    // known role: the report waits for CAP_CERTS (a silent writer's heartbeats across a fork still count).
    if (p.lastSeq <= this.head.seq && p.lastSeq > 0n) {
      const ours = this.chainAt.get(p.lastSeq);
      if (ours && !eq(ours.slice(0, 16), p.chain16)) {
        // an agent cap never reports forks (E-A3: it never checkpoints either); its claim is ignored
        if (info && personWriter(info)) return this.detach("ERR_RELAY_EQUIVOCATION", `presence from a writer reports a different chain at seq ${p.lastSeq} (5.8 b)`, r.capId);
        if (!info && !this.forkReports.has(kh(r.capId))) { this.forkReports.set(kh(r.capId), { lastSeq: p.lastSeq, chain16: p.chain16 }); void this.queryCaps([r.capId]); }
      }
    }
    // a writer has applied entries we never got (a dropped tail fanout leaves no later frame to show the gap): ask
    if (role >= 3 && p.lastSeq > this.head.seq && this.state === "live" && this.gapAsk !== this.head.seq) { this.gapAsk = this.head.seq; this.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: this.head.seq, sinceHash: this.head.hash })); }
    this.o.hooks.presence?.({ capId: r.capId, plain: p, role });
  }
  putStamp(deviceTag: Uint8Array, fTag: Uint8Array, slot: number, s: C.StampPlain) {
    const keys = this.keys(this.curEpoch); if (!keys || this.o.me.role < 3 || this.state !== "live") return;
    this.send(W.FT.STAMP_PUT, C.sealStamp(keys, this.o.roomId, deviceTag, fTag, slot, s, this.o.hedger));
  }
  private onStampFanout(f: W.Frame) {
    const keys = this.keys(f.epoch) ?? this.keys(this.curEpoch); if (!keys) return;
    try {
      const s = C.openStamp(keys, this.o.roomId, f.body);
      this.o.hooks.stamp?.(s);
    } catch { /* forged or stale stamp: ignored (ADR-13) */ }
  }

  // ---------- checkpoints (5.11) ----------
  private async onSyncCheckpoint(f: W.Frame, capAsked = false) {
    const sc = W.decodeSyncCheckpoint(f.body);
    const h = W.decodeCkptHeader(sc.header);
    const author = this.caps.get(kh(h.authorCapId));
    if (!author && !capAsked && this.state === "live" && this.sock?.open) {
      // a live notice from a cap this device has not cached yet: ask for it (the reply echoes the request_id) and handle the
      // header after the reply; its CHECKPOINT_STATUS waits in hdrWait meanwhile
      this.hdrWait.set(kh(h.checkpointId), undefined);
      const done = () => { if (this.state === "live") void this.enqueue(() => this.onSyncCheckpoint(f, true)); else this.hdrWait.delete(kh(h.checkpointId)); };
      this.capWait(this.send(W.FT.CAP_QUERY, W.encodeCapQuery([h.authorCapId])), done);
      return;
    }
    // E-A3: an agent cap never authors a checkpoint. A live notice from one (a lax relay) is ignored: not adopted, not
    // attested; served at join it is a relay fault like any non-writer header
    if (author && author.role >= 3 && !personWriter(author) && this.state === "live") { this.hdrWait.delete(kh(h.checkpointId)); this.agentCkpts.add(kh(h.checkpointId)); return; }
    if (!author || !personWriter(author) || !C.verifyCkptHeader(author.pub, sc.header, sc.authorSig)) return this.detach("ERR_RELAY_EQUIVOCATION", "checkpoint header signature");
    // reader 5: the header's author is checked like an op's (5.3, ADR-08): this room, min_epoch, not revoked by covers_seq
    if (!eq(h.roomId, this.o.roomId)) return this.detach("ERR_RELAY_EQUIVOCATION", "checkpoint header for another room");
    if (author.certs[0].minEpoch > h.epoch) return this.detach("ERR_RELAY_EQUIVOCATION", "checkpoint header below the author's min_epoch");
    if (this.ckptAuthorRevoked(author, h)) return;
    if (this.state === "live") {
      // a live notice of another peer's commit (driver ruling 2026-11-30): this device already holds the state, so it
      // checks the header against its own chain and keeps it for the CHECKPOINT_STATUS that follows; no fetch
      // a header past this device's head is normal (dropped fanouts, a burst still arriving): it is checked when the
      // chain reaches covers_seq (checkDeferred)
      const mine = h.coversSeq <= this.head.seq ? this.chainAt.get(h.coversSeq) : undefined;
      if (mine && !eq(mine, h.coversChainHash)) return this.detach("ERR_RELAY_EQUIVOCATION", "live checkpoint header does not match this device's chain");
      this.liveHeaders.set(kh(h.checkpointId), h);
      if (this.hdrWait.has(kh(h.checkpointId))) { const st = this.hdrWait.get(kh(h.checkpointId)); this.hdrWait.delete(kh(h.checkpointId)); if (st !== undefined) await this.attest(h.checkpointId, st); }
      return;
    }
    // plain 7: Plan 2 checks covers_chain_hash against this device's chain where it holds that seq, as the live path does
    { const mine = h.coversSeq > 0n ? this.chainAt.get(h.coversSeq) : undefined; if (mine && !eq(mine, h.coversChainHash)) return this.detach("ERR_RELAY_EQUIVOCATION", "checkpoint header does not match this device's chain at covers_seq"); }
    this.ckptPhase = { coversSeq: h.coversSeq, coversChainHash: h.coversChainHash };
    this.pendingFetch = true;
    this.remember(h.checkpointId, h.authorCapId);
    this.activeCkpt = h.checkpointId; this.activeCkptStatus = sc.status; this.coversSeq = h.coversSeq; this.coversChainHash = h.coversChainHash;
    // Fetch and import after the records walk gives us the key for h.epoch.
    let running = false;
    this.ckptTask = async () => {
      if (!this.pendingFetch || running) return; running = true;
      // pendingFetch stays set while the checkpoint docs import, so tail entries stay buffered behind them (C17)
      // not imported (no key, download failed): the share before covers_seq is only in it. pendingFetch stays set, so
      // neither the HWM nor the saved resume point passes covers_seq and tail entries never land on empty docs; the
      // share detaches, and the next start or rejoin is served plan 2 again (design-gate C23)
      let ok = false;
      try { ok = await run(); } catch (err) { if (err instanceof WebAssembly.RuntimeError) return; throw err; } finally { running = false; if (ok) { this.pendingFetch = false; this.o.hooks.flush?.(); } }
      if (!ok && this.state !== "detached") this.detach("ERR_COMMIT_MISMATCH", "checkpoint not imported: the share cannot be rebuilt without it");
    };
    const run = async (): Promise<boolean> => {
      if (this.ckptAuthorRevoked(author, h)) return false;           // the records walk below covers_seq is in now
      const keys = this.keys(h.epoch);
      if (!keys) { this.o.hooks.alert("ERR_COMMIT_MISMATCH", "no key for checkpoint epoch"); return false; }
      const docs = await this.fetchCheckpoint(h, keys);
      if (!docs) return false;
      // a checkpoint doc names no op: its quarantine key is sha256(checkpoint_id || doc_id). A doc that hung or trapped
      // the decoder in an earlier Worker cannot be skipped (the share's state before coversSeq is only in it): detach.
      const keyOf = (docId: Uint8Array) => kh(C.sha256(cat(h.checkpointId, docId)));
      if (docs.some(([docId]) => this.quarantined.has(keyOf(docId)))) { this.detach("ERR_DECODE_QUARANTINED", "checkpoint doc quarantined: the share cannot be rebuilt without it"); return false; }
      this.seedConfirmed(docs, h, keys, keyOf);
      for (const [docId, snap] of docs) {
        // a doc that did not import leaves the share without its state before covers_seq: a trap goes to the window
        // (the next Worker finds the doc quarantined and detaches), any other error detaches now (design-gate C12/U2)
        try { await this.o.hooks.apply({ docId, kind: 1, update: snap, capId: null, seq: h.coversSeq, checkpoint: true, catchup: this.state === "catching-up", opHash: keyOf(docId) }); }
        catch (e) { if (e instanceof WebAssembly.RuntimeError) throw e; this.o.hooks.alert("ERR_DECODE_QUARANTINED", `checkpoint doc: ${(e as Error).message}`); return false; }
      }
      return true;
    };
    // runs at SYNC_DONE, after the Plan 2 records walk (5.6 step 4): keys for h.epoch and revocations are known then
  }
  private ckptTask: (() => Promise<void>) | null = null;
  private ckptAuthorRevoked(author: CapInfo, h: W.CheckpointHeader): boolean {
    const rAt = this.chainRevokedAt(author);
    if (rAt === undefined || rAt > h.coversSeq) return false;
    this.detach("ERR_RELAY_EQUIVOCATION", `checkpoint header by a cap revoked at seq ${rAt} (ADR-08)`, author.capId);
    return true;
  }
  /** Plan 2 join (reader 4): confirmed_vv at covers_seq from the bundle's snapshot versions (header metadata only, no
   *  import), exact when they reproduce keyed_state_digest; else the author bundled unconfirmed local changes and this
   *  device marks its map approximate */
  private seedConfirmed(docs: Array<[Uint8Array, Uint8Array]>, h: W.CheckpointHeader, keys: C.EpochKeys, keyOf: (docId: Uint8Array) => string) {
    const m = new Map<string, VV>();
    for (const [docId, snap] of docs) {
      let have: Map<string, number>;
      // a remote header decode: watched under the doc's checkpoint key, a trap rethrown (4.3 item 5, design-gate C14/C15)
      const read = () => decodeImportBlobMeta(snap, false).partialEndVersionVector.toJSON() as Map<string, number>;
      try { have = this.o.hooks.watched ? this.o.hooks.watched(keyOf(docId), read) : read(); } catch (err) { if (err instanceof WebAssembly.RuntimeError) throw err; continue; }
      const vv: VV = []; for (const [p, c] of have) if (c > 0) vvSet(vv, BigInt(p), c);
      if (vv.length) m.set(kh(docId), vv);
    }
    for (const [k, vv] of this.confirmed) { const t = m.get(k) ?? []; for (let i = 0; i < vv.length; i += 2) { const p = vv[i] as bigint, c = vv[i + 1] as number; if (vvGet(t, p) < c) vvSet(t, p, c); } m.set(k, t); }
    for (const [k, vv] of m) m.set(k, vv.slice());
    this.confirmed = m; this.confLog = []; this.confFloor = h.coversSeq;
    this.confirmedApprox = !eq(C.keyedStateDigest(keys.K_commit, this.fingerprintAt()), h.keyedStateDigest);
  }
  /** The bundle, or null. `out.transient` is set when the relay did not serve it (a status other than 200, or no
   *  answer): that says nothing about the checkpoint, so an attester sends no verdict (design-gate U4). */
  private async fetchCheckpoint(h: W.CheckpointHeader, keys: C.EpochKeys, out?: { transient: boolean }): Promise<Array<[Uint8Array, Uint8Array]> | null> {
    const path = `/v1/rooms/${this.roomB64u}/checkpoints/${b64u(h.checkpointId)}`;
    let res: Awaited<ReturnType<RoomClient["http"]>>;
    try { res = await this.http("GET", path, new Uint8Array(0)); }
    catch (e) { if (out) out.transient = true; this.o.hooks.alert("ERR_COMMIT_MISMATCH", `checkpoint blob: ${(e as Error).message}`); return null; }
    if (res.status !== 200 && out) out.transient = true;
    if (res.status !== 200 || BigInt(res.body.length) !== h.blobLen || !eq(C.sha256(res.body), h.blobSha256)) { this.o.hooks.alert("ERR_COMMIT_MISMATCH", `checkpoint blob status ${res.status}`); return null; }
    try { return C.decodeBundle(C.openCheckpointBlob(keys, this.o.roomId, h.checkpointId, res.body)); }
    catch (e) { this.o.hooks.alert("ERR_COMMIT_MISMATCH", `checkpoint blob: ${(e as Error).message}`); return null; }
  }
  async http(method: "GET" | "PUT" | "POST", path: string, body: Uint8Array) {
    // the relay refuses a signature it has seen (over method, path, body hash and the second; ed25519 is deterministic),
    // and accepts a second within 300 s of its clock. A request for the same path in one second is signed for the next
    // second instead (no wait: a FakeClock never fires one). A 401 is signed once more a second later: a Worker that
    // replaced another may ask for the path the last one fetched in the same second (a Plan 2 or resumed attest download)
    const k = `${method} ${path}`, last = this.signedAt.get(k), now = BigInt(Math.floor(this.o.clock.now() / 1000));
    const ts = last !== undefined && last >= now ? last + 1n : now;
    let res = await this.signedHttp(k, method, path, body, ts);
    if (res.status === 401) res = await this.signedHttp(k, method, path, body, ts + 1n);
    return res;
  }
  private signedHttp(k: string, method: "GET" | "PUT" | "POST", path: string, body: Uint8Array, ts: bigint) {
    if (this.signedAt.size > 64) for (const [kk, t] of this.signedAt) if (t < ts - 300n) this.signedAt.delete(kk);
    this.signedAt.set(k, ts);
    const headers = C.signHttp(this.o.me.seed, this.o.me.capId, this.o.me.chain, method, path, body, ts);
    const base = this.o.httpBase ?? this.o.relayUrl.replace(/^ws/, "http");
    return this.o.transport.http({ method, url: base + path, headers: { ...headers, "content-type": "application/octet-stream" }, body: method === "GET" ? undefined : body });
  }
  private signedAt = new Map<string, bigint>();
  fingerprintAt(seq?: bigint): Uint8Array { return fingerprintOf(seq === undefined ? this.confirmed : this.confirmedAt(seq)); }
  /** ADR-01 trigger, evaluated after every OP_BATCH/OP_FANOUT/ack (E7.2). */
  trigger(): boolean {
    const n = BigInt(this.o.compactSeqs ?? COMPACT_SEQS);
    return this.head.seq > 0n && (this.head.seq - this.coversSeq >= n || this.tailBytes >= (this.o.compactBytes ?? COMPACT_BYTES) || this.rotatedSinceCkpt);
  }
  /** E-A3: an agent cap never commits, attests or leads a checkpoint (the `agentCheckpointQuorum` null arm lets it) */
  private ckptMemo: { c0: Uint8Array; ok: boolean } | null = null;
  /** E-A3: agent caps never elect or attest (decoded once per own leaf cert, not on every OP_ACK) */
  private ckptOk(): boolean {
    if (this.o.mutant?.agentCheckpointQuorum) return true;
    const c0 = this.o.me.chain[0];
    if (this.ckptMemo?.c0 !== c0) { let ok = true; try { ok = C.mayCheckpoint(W.decodeCapCert(c0)); } catch { /* unparsable: keep the old behaviour */ } this.ckptMemo = { c0, ok }; }
    return this.ckptMemo.ok;
  }
  private maybeElect() {
    // an approximate confirmed_vv would seal a digest exact peers dispute: leave the commit to them (design-gate U3)
    if (this.o.me.role < 3 || !this.ckptOk() || this.state !== "live" || this.electT || this.commitInflight || this.confirmedApprox || !this.trigger() || !this.o.hooks.snapshotDocs) return;
    if (this.casLostAt !== null) {   // a lost CAS gets one retry at the same head; new entries reset it
      if (this.head.seq !== this.casLostAt) { this.casLostAt = null; this.casRetried = false; }
      else if (this.casRetried) return;
      else this.casRetried = true;
    }
    const now = this.o.clock.now();
    const onlineCaps = [...this.online].filter(([, t]) => now - t <= ONLINE_MS).map(([k]) => this.caps.get(k)).filter((c): c is CapInfo => !!c && c.role >= 3 && (!!this.o.mutant?.agentCheckpointQuorum || !C.isAgent(c.certs[0])));
    const adminOnline = onlineCaps.some((c) => c.role === 4);
    let leader: boolean;
    if (this.o.me.role === 4) leader = true;
    else if (adminOnline) leader = false;
    else leader = onlineCaps.every((c) => cmp(this.o.me.capId, c.capId) < 0);
    let delay = 0;
    if (!leader) { const r = new Uint8Array(2); this.o.random.fill(r); delay = 2000 + Math.floor(((r[0] << 8) | r[1]) / 65536 * 3000); }
    const startCovers = this.coversSeq;
    this.electT = this.o.clock.setTimeout(() => { this.electT = null; if (this.coversSeq === startCovers) void this.enqueue(async () => { await this.commitCheckpoint(); }); }, delay);
  }
  async commitCheckpoint(): Promise<boolean> {
    if (this.commitInflight || this.confirmedApprox || !this.trigger() || this.state !== "live" || !this.o.hooks.snapshotDocs) return false;
    const keys = this.keys(this.curEpoch); if (!keys) return false;
    this.commitInflight = true;
    try { return await this.commitNow(keys); } finally { if (!this.pendingCommit) this.commitInflight = false; }
  }
  private commitInflight = false; private commitReqId = -1; private casLostAt: bigint | null = null; private casRetried = false;
  private async commitNow(keys: C.EpochKeys): Promise<boolean> {
    const coversSeq = this.head.seq, coversChainHash = this.head.hash;
    // snapshotDocs drains the engine's import buffer first (live batching, KILL-12): every accepted entry through
    // coversSeq is confirmed by then. The fingerprint is confirmed_vv at exactly coversSeq, taken after it (entries
    // that arrived meanwhile are taken back out); the snapshots may hold later ops too (a superset is safe). Read
    // before the drain, the digest left out buffered entries coversSeq counts and honest attesters disputed (U1).
    const docs = (await this.o.hooks.snapshotDocs!()).sort((a, b) => cmp(a[0], b[0]));
    if (coversSeq < this.confFloor || this.confirmedApprox) return false;
    const fp = this.fingerprintAt(coversSeq);
    const ckptId = new Uint8Array(16); this.o.random.fill(ckptId); if (isZero(ckptId)) ckptId.set(C.sha256(cat(coversChainHash, u64(BigInt(this.o.clock.now())))).slice(0, 16));
    const blob = C.sealCheckpointBlob(keys, this.o.roomId, ckptId, C.encodeBundle(docs), (padded) => this.o.hedger.nonce(this.curEpoch, 0x30, padded));
    const blobId = new Uint8Array(16); blobId.set(C.sha256(cat(ckptId, A("blob"))).slice(0, 16));
    const digest = C.keyedStateDigest(keys.K_commit, fp);
    const header = W.encodeCkptHeader({ epoch: this.curEpoch, roomId: this.o.roomId, checkpointId: ckptId, prevCheckpointId: this.activeCkpt, coversSeq, coversChainHash, keyedStateDigest: digest, blobId, blobSha256: C.sha256(blob), blobLen: BigInt(blob.length), authorCapId: this.o.me.capId });
    const res = await this.http("PUT", `/v1/rooms/${this.roomB64u}/checkpoints/${b64u(ckptId)}`, blob);
    if (res.status !== 201) { this.o.hooks.alert("CHECKPOINT_UPLOAD", `status ${res.status} ${utf8(res.body)}`); return false; }
    // the world may have moved during the upload (another commit, a rotation): commit only against the view we sealed
    if (this.state !== "live" || !eq(this.activeCkpt, W.decodeCkptHeader(header).prevCheckpointId) || this.keys(this.curEpoch) !== keys) return false;
    this.commitReqId = this.send(W.FT.CHECKPOINT_COMMIT, W.encodeCkptCommit({ header, authorSig: C.signCkptHeader(this.o.me.seed, header) }));
    this.pendingCommit = { id: ckptId, coversSeq, coversChainHash, bytes: this.tailBytes };
    return true;
  }
  private pendingCommit: { id: Uint8Array; coversSeq: bigint; coversChainHash: Uint8Array; bytes: number } | null = null;
  private async onCkptStatus(f: W.Frame) {
    const s = W.decodeCkptStatus(f.body);
    if (this.pendingCommit && eq(s.checkpointId, this.pendingCommit.id)) {
      this.stats.checkpointsCommitted++;
      this.remember(s.checkpointId, this.o.me.capId);
      this.activeCkpt = s.checkpointId; this.activeCkptStatus = s.status; this.coversSeq = this.pendingCommit.coversSeq; this.coversChainHash = this.pendingCommit.coversChainHash;
      this.tailBytes = 0; this.rotatedSinceCkpt = false; this.pendingCommit = null; this.commitInflight = false; this.casLostAt = null; return;
    }
    if (eq(s.checkpointId, this.activeCkpt)) {
      if (s.status === 3) {
        // ROLLED_BACK (5.11): a DISPUTE from an ADMIN or 2 WRITE peers moved the relay's active back to prev; follow it
        // and flag the author
        const p = this.prevCkpt; const author = this.activeAuthor;
        this.activeCkpt = p?.id ?? zeros(16); this.activeCkptStatus = p?.status ?? 0; this.coversSeq = p?.coversSeq ?? 0n; this.coversChainHash = p?.coversChainHash ?? zeros(32);
        this.activeAuthor = p?.author ?? null; this.prevCkpt = null;
        this.o.hooks.alert("ERR_COMMIT_MISMATCH", "checkpoint rolled back after a dispute (5.11)", author ?? undefined);
        return;
      }
      this.activeCkptStatus = s.status; return;
    }
    // Someone else's commit: attest per ADR-15 (status 1 PROVISIONAL or 2 VERIFIED).
    if (s.status !== 1 && s.status !== 2) return;
    if (this.hdrWait.has(kh(s.checkpointId))) { this.hdrWait.set(kh(s.checkpointId), s.status); return; }
    await this.attest(s.checkpointId, s.status);
  }
  /** ADR-15: download, verify, import into scratch, compare digest and version vectors, then ATTEST or DISPUTE. */
  async attest(ckptId: Uint8Array, status: number) {
    const q = await this.queryCheckpointHeader(ckptId);
    // E-A3: a checkpoint by an agent cap is never adopted or attested
    const qa = q ? this.caps.get(kh(q.authorCapId)) : undefined;
    if (this.agentCkpts.has(kh(ckptId)) || (qa && !personWriter(qa))) { this.agentCkpts.add(kh(ckptId)); return; }
    this.remember(ckptId, q?.authorCapId ?? null);
    this.activeCkpt = ckptId; this.activeCkptStatus = status; this.tailBytes = 0; this.rotatedSinceCkpt = false;
    if (q) { this.coversSeq = q.coversSeq; this.coversChainHash = q.coversChainHash; }
    if (!q || this.o.me.role < 3 || !this.ckptOk()) return;
    // behind covers_seq: attest when the chain reaches it, with confirmed_vv at exactly that point
    if (q.coversSeq > this.head.seq) { this.deferredAttest = { ckptId, status, q }; return; }
    await this.attestWith(ckptId, q);
  }
  /** checkpoint ids authored by agent caps (E-A3): ignored */
  private agentCkpts = new Set<string>();
  private deferredAttest: { ckptId: Uint8Array; status: number; q: W.CheckpointHeader } | null = null;
  /** called after each entry is applied (fanout, batch or own ack): run a deferred attest once the chain reaches it */
  private async checkDeferred() {
    const d = this.deferredAttest; if (!d || this.head.seq < d.q.coversSeq) return;
    this.deferredAttest = null;
    if (!eq(this.activeCkpt, d.ckptId)) return;
    const mine = this.chainAt.get(d.q.coversSeq);
    if (mine && !eq(mine, d.q.coversChainHash)) return this.detach("ERR_RELAY_EQUIVOCATION", "live checkpoint header does not match this device's chain");
    await this.attestWith(d.ckptId, d.q);
  }
  private async attestWith(ckptId: Uint8Array, q: W.CheckpointHeader) {
    const keys = this.keys(q.epoch); if (!keys || this.confirmedApprox) return;
    // entries the engine still holds in its import batch, or waiting on a cold doc's load, confirm only when they are
    // imported, and a cold doc's queued updates are guard-checked only now: judge the confirmed state through
    // covers_seq with all of that done (KILL-12 live batching; design-gate C36, U2 on ea43c53)
    try { if (this.o.hooks.settle) await this.o.hooks.settle(); else this.o.hooks.flush?.(); }
    catch (err) { if (err instanceof WebAssembly.RuntimeError) return; throw err; }   // a trap: the window reports it
    // below the floor confirmed_vv at covers_seq cannot be rebuilt exactly (restart, checkpoint join): no verdict
    if (this.confirmedApprox || q.coversSeq < this.confFloor) return;
    const fetched = { transient: false };
    const docs = await this.fetchCheckpoint(q, keys, fetched);
    if (!docs && fetched.transient) return;
    const atCovers = this.confirmedAt(q.coversSeq);
    const own = C.keyedStateDigest(keys.K_commit, this.fingerprintAt(q.coversSeq));
    let ok = !!docs && eq(own, q.keyedStateDigest), persisted = false;
    if (ok && docs) {
      // every doc this device holds confirmed ops for must be in the bundle at or past its confirmed_vv
      // R1 (ADR-15): each snapshot is imported into a scratch doc (checksum on, mode "snapshot") and its version read
      // from that import; a snapshot that does not decode, or is not a snapshot, is a DISPUTE
      const inBundle = new Map<string, Map<string, number>>();
      // a trap or a second expiry below replaces the Worker; the attest in progress is kept, so the next Worker sends
      // the DISPUTE its quarantined snapshot calls for (design-gate C17: the relay never sends this notice again)
      await this.storeOp(() => this.o.store.put("attest", this.roomB64u, cat(u64(BigInt(Math.floor(this.o.clock.now() / 1000))), W.encodeCkptHeader(q))));
      persisted = true;
      // the scratch decode runs under the decode watchdog, keyed by the snapshot's hash (4.3 item 5, design-gate C18):
      // a snapshot that stalls twice or traps is quarantined, and a quarantined snapshot is a DISPUTE
      for (const [d, snap] of docs) {
        const key = kh(C.sha256(snap));
        let v: Map<string, number> | null = null;
        if (!this.quarantined.has(key)) {
          try { v = this.o.hooks.watched ? this.o.hooks.watched(key, () => scratchSnapshotVV(snap)) : scratchSnapshotVV(snap); }
          catch (err) { if (err instanceof WebAssembly.RuntimeError) return; throw err; }   // the Worker is being replaced
        }
        if (!v) { ok = false; break; }
        inBundle.set(kh(d), v);
      }
      if (ok) for (const [k, vv] of atCovers) {
        if (!vv.length) continue;
        const have = inBundle.get(k);
        if (!have) { ok = false; break; }
        for (let i = 0; i < vv.length; i += 2) if ((have.get(String(vv[i])) ?? 0) < (vv[i + 1] as number)) ok = false;
        if (!ok) break;
      }
    }
    this.sendVerdict(ckptId, q, !ok);
    if (persisted) await this.clearAttestDue();
  }
  private sendVerdict(ckptId: Uint8Array, q: W.CheckpointHeader, dispute: boolean) {
    if (dispute) this.stats.disputes++; else this.stats.attests++;
    const sig = C.signAttest(this.o.me.seed, dispute, this.o.roomId, ckptId, q.keyedStateDigest, this.o.me.capId);
    this.send(dispute ? W.FT.CHECKPOINT_DISPUTE : W.FT.CHECKPOINT_ATTEST, W.encodeAttest({ checkpointId: ckptId, digest: q.keyedStateDigest, capId: this.o.me.capId, sig }), q.epoch);
  }
  /** an attest a replaced Worker left unfinished (its header was verified when it arrived, then stored) */
  private attestDue: { q: W.CheckpointHeader; at: bigint } | null = null;
  private resuming = false;
  private async clearAttestDue() { this.attestDue = null; await this.storeOp(() => this.o.store.del("attest", this.roomB64u)).catch(() => undefined); }
  /** Finish an attest whose scratch decode replaced the Worker (design-gate C17). A snapshot of the bundle that is
   *  quarantined now (a trap, or its second expiry) or does not decode is a DISPUTE (4.3 item 5). When every snapshot
   *  decodes, nothing is sent: an ATTEST needs confirmed_vv exactly at covers_seq, which a restart does not keep. Each
   *  decode is watched again, so a first expiry that repeats quarantines the snapshot and the next Worker disputes. */
  private async resumeAttest() {
    const { q, at } = this.attestDue!;
    // the first Worker's download of this bundle was signed at or before `at`: this one is signed for a later second
    // (the relay refuses a signature it has seen)
    const path = `/v1/rooms/${this.roomB64u}/checkpoints/${b64u(q.checkpointId)}`;
    if ((this.signedAt.get(`GET ${path}`) ?? -1n) < at) this.signedAt.set(`GET ${path}`, at);
    const keys = this.keys(q.epoch);
    const docs = keys && this.o.me.role >= 3 ? await this.fetchCheckpoint(q, keys, { transient: false }) : null;
    if (!docs) return this.clearAttestDue();                  // no key or role, or the bundle is gone (superseded)
    let dispute = false;
    for (const [, snap] of docs) {
      const key = kh(C.sha256(snap));
      if (this.quarantined.has(key)) { dispute = true; break; }
      let v: Map<string, number> | null;
      try { v = this.o.hooks.watched ? this.o.hooks.watched(key, () => scratchSnapshotVV(snap)) : scratchSnapshotVV(snap); }
      catch (err) { if (err instanceof WebAssembly.RuntimeError) return; throw err; }   // the Worker is being replaced
      if (!v) { dispute = true; break; }
    }
    if (dispute) this.sendVerdict(q.checkpointId, q, true);
    await this.clearAttestDue();
  }
  /** Headers reach clients through SYNC_CHECKPOINT on join; for live attest the hook provides it. */
  headerSource: ((id: Uint8Array) => W.CheckpointHeader | null) | null = null;
  private async queryCheckpointHeader(id: Uint8Array): Promise<W.CheckpointHeader | null> { const h = this.liveHeaders.get(kh(id)); if (h) { this.liveHeaders.delete(kh(id)); return h; } return this.headerSource?.(id) ?? null; }
  /** headers of other peers' commits, from the live SYNC_CHECKPOINT notice, until their CHECKPOINT_STATUS */
  private liveHeaders = new Map<string, W.CheckpointHeader>();
  /** the checkpoint active before the current one, for ROLLED_BACK (5.11) */
  private prevCkpt: { id: Uint8Array; status: number; coversSeq: bigint; coversChainHash: Uint8Array; author: Uint8Array | null } | null = null;
  private activeAuthor: Uint8Array | null = null;
  private remember(newId: Uint8Array, author: Uint8Array | null) {
    if (!eq(newId, this.activeCkpt)) this.prevCkpt = { id: this.activeCkpt, status: this.activeCkptStatus, coversSeq: this.coversSeq, coversChainHash: this.coversChainHash, author: this.activeAuthor };
    this.activeAuthor = author;
  }
  /** per author, the highest verified parent seq of its ops seen by this client: a floor for its next parent (5.8 a) */
  private authorPrev = new Map<string, bigint>();
  /** live headers waiting on their author's cap; value is the CHECKPOINT_STATUS seen meanwhile */
  private hdrWait = new Map<string, number | undefined>();
}
export { hex as hexOf };

/** one doc's confirmed_vv as flat pairs [peer, counter, peer, counter, ...], in insertion order: a Map per doc cost
 *  ~200 B of JS heap, ~490 KiB on a 2,500-note share (SPEC 4.3 item 4, KILL-05); a doc's writers are few */
export type VV = Array<bigint | number>;
function vvGet(v: VV, p: bigint): number { for (let i = 0; i < v.length; i += 2) if (v[i] === p) return v[i + 1] as number; return 0; }
function vvSet(v: VV, p: bigint, c: number) { for (let i = 0; i < v.length; i += 2) if (v[i] === p) { v[i + 1] = c; return; } v.push(p, c); }
function vvDel(v: VV, p: bigint) { for (let i = 0; i < v.length; i += 2) if (v[i] === p) { v.splice(i, 2); return; } }
function vvPairs(v: VV): Array<[bigint, number]> { const o: Array<[bigint, number]> = []; for (let i = 0; i < v.length; i += 2) o.push([v[i] as bigint, v[i + 1] as number]); return o; }
/** canonical state fingerprint of a confirmed map (doc -> peer -> counter) */
function fingerprintOf(m: Map<string, VV>): Uint8Array {
  const docs = [...m].sort((a, b) => cmp(unhex(a[0]), unhex(b[0])))
    .map(([d, vv]) => [unhex(d), vvPairs(vv).sort((x, y) => (x[0] < y[0] ? -1 : 1))] as [Uint8Array, Array<[bigint, number]>]);
  return C.stateFingerprint(docs);
}
/** R1: a bundled snapshot imported into a scratch doc; its oplog version, or null when it is not a whole, decodable
 *  snapshot (checksum on). The scratch doc and its handles are freed before return. */
export function scratchSnapshotVV(snap: Uint8Array): Map<string, number> | null {
  try {
    if (guardImportBlob(snap)) return null;
    const meta = decodeImportBlobMeta(snap, true);
    if (meta.mode !== "snapshot") return null;
    return scratchScope(() => {
      const d = scratchDoc(new LoroDoc());
      const st = d.import(snap);
      if (st.pending) return null;
      return vvOf(d);
    });
  } catch (err) { if (err instanceof WebAssembly.RuntimeError) throw err; return null; }
}

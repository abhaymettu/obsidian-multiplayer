// In-memory OBRE-1 relay for tests (SPEC 5.1, 5.3, 5.6, 5.7, 5.8, 5.10, 5.11, 5.14, 5.15, 5.16, 5.19).
// Behaviour follows the contract; the production relay is BUILD-2's Rust crate.
import type { HttpReq, HttpRes, Socket } from "@obsidian-mp/core";
import * as W from "@obsidian-mp/core/wire";
import * as C from "@obsidian-mp/core/crypto";
import { b64u, cat, cmp, eq, hex, unb64u, zeros, A } from "../../../packages/core/src/util/bytes.js";

export const ERR = { CAP_DENIED: 1, AUTH_FAILED: 2, TOO_LARGE: 3, RATE: 4, BAD_FRAME: 5, CAS: 6, REVOKED: 7, EPOCH_STALE: 8, NO_ROOM: 9, ANCHOR_PRUNED: 10, UNSUPPORTED: 11, QUOTA: 12 } as const;
const CLOSING = new Set<number>([2, 3, 5, 7, 11]);
const key = (b: Uint8Array) => hex(b);
const unhexKey = (k: string) => Uint8Array.from(k.match(/../g)!.map((x) => parseInt(x, 16)));

export interface LogRow { seq: bigint; epoch: number; entryType: number; opId?: Uint8Array; capId?: Uint8Array; chainHash: Uint8Array; prevChainHash: Uint8Array; tsMs: bigint; entry: Uint8Array }
export interface Ckpt { id: Uint8Array; prev: Uint8Array; epoch: number; coversSeq: bigint; header: Uint8Array; sig: Uint8Array; status: number; verifiedMs: number; authorCap: Uint8Array; attests: Map<string, number> }
export interface Room {
  roomId: Uint8Array; adminPub: Uint8Array; curEpoch: number; headSeq: bigint; headHash: Uint8Array; log: LogRow[]; opIds: Map<string, bigint>;
  revoked: Map<string, bigint>; caps: Map<string, Uint8Array[]>; ckpts: Map<string, Ckpt>; active: Uint8Array | null; prevVerified: Uint8Array | null;
  stamps: Map<string, Uint8Array>; blobs: Map<string, Uint8Array>; ckptBlobs: Map<string, { data: Uint8Array; ms: number }>; lastRecordHash: Uint8Array;
  prunedThrough: bigint; trimThrough: bigint; chainAt: Map<bigint, Uint8Array>; presigned: Map<string, number>;
  /** B5 single-use edit-link boxes: lookup key hex to sealed box, burned on first claim */
  boxes: Map<string, Uint8Array>;
  /** P1-7 nonce claims: lookup key to the claiming nonce (hex), claim time and box, readable to that nonce for 10 min */
  boxClaims: Map<string, { nonce: string; at: number; body: Uint8Array }>;
}
interface Conn {
  id: number; room: Room; authed: boolean; capId?: Uint8Array; role: number; chain: Uint8Array[]; sentCaps: Set<string>; expS?: bigint;
  open: boolean; deliver: (f: Uint8Array) => void; kill: (code: number) => void; opTokens: number; ephTokens: number; lastRefill: number;
  /** E-A1 leaf flags bit 1, and the leaf's issuer (admin_pub for a length-1 chain): the relay's per-sponsor limits */
  isAgent?: boolean; sponsor?: string;
}

export interface MemRelayOptions {
  now?: () => number; random?: (b: Uint8Array) => void;
  /** relay/src/lib.rs Limits: agent_sockets_per_sponsor 16, sponsor_op_rate 120/s, sponsor_op_burst 240 */
  limits?: { agentSocketsPerSponsor?: number; sponsorOpRate?: number; sponsorOpBurst?: number };
  /** null arms, as the Rust relay's limits.mutant(): agentCheckpointQuorum lets agent keys commit and attest */
  mutant?: { agentCheckpointQuorum?: boolean };
}
/** SHA-256("obmp-peer-v1" || cap_id)[..4] (2.5.1), as relay/src/room.rs tag32 */
const tag32 = (capId: Uint8Array) => hex(C.sha256(cat(A("obmp-peer-v1"), capId)).subarray(0, 4));

/** Pair of sockets: the client side implements core Socket. */
function socketPair(): { client: Socket & { _recv(f: Uint8Array): void; _closed(c: number): void }; onClientSend: (cb: (f: Uint8Array) => void) => void; onClientClose: (cb: () => void) => void } {
  let msgCb: ((f: Uint8Array) => void) | null = null, closeCb: ((c: number) => void) | null = null;
  let sendCb: ((f: Uint8Array) => void) | null = null, cc: (() => void) | null = null;
  const pending: Uint8Array[] = [];
  let selfClosed = false;
  const client = {
    open: true,
    send(f: Uint8Array) { if (!client.open) return; const c = f.slice(); queueMicrotask(() => sendCb?.(c)); },
    close(code?: number) { if (!client.open) return; client.open = false; selfClosed = true; queueMicrotask(() => { cc?.(); closeCb?.(code ?? 1000); }); },
    onMessage(cb: (f: Uint8Array) => void) { msgCb = cb; while (pending.length) cb(pending.shift()!); },
    onClose(cb: (c: number) => void) { closeCb = cb; },
    // frames the relay sent before it closed still arrive, then the close (WebSocket order); a client close drops them
    _recv(f: Uint8Array) { if (!client.open) return; queueMicrotask(() => { if (selfClosed) return; if (msgCb) msgCb(f); else pending.push(f); }); },
    _closed(c: number) { if (!client.open) return; client.open = false; queueMicrotask(() => closeCb?.(c)); },
  };
  return { client, onClientSend: (cb) => { sendCb = cb; }, onClientClose: (cb) => { cc = cb; } };
}

export class MemRelay {
  rooms = new Map<string, Room>();
  conns = new Set<Conn>();
  private nextId = 1;
  now: () => number;
  random: (b: Uint8Array) => void;
  /** Hook for ByzRelay: rewrite frames the relay sends to a connection. Return [] to drop. */
  outFilter: (connId: number, roomId: Uint8Array, frame: Uint8Array) => Uint8Array[] = (_c, _r, f) => [f];
  stats = { persistedBytes: 0, errors: [] as Array<{ code: number; connId: number }> };
  httpReplay = new Map<string, number>();

  limits: { agentSocketsPerSponsor: number; sponsorOpRate: number; sponsorOpBurst: number };
  mutant: { agentCheckpointQuorum?: boolean };
  /** per room: tag32 -> the first cap_id seen with it; per room and sponsor: the agents' op bucket (AINV-06) */
  private capTags = new WeakMap<Room, Map<string, string>>();
  private sponsorBuckets = new WeakMap<Room, Map<string, { tokens: number; last: number }>>();
  constructor(o: MemRelayOptions = {}) {
    this.limits = { agentSocketsPerSponsor: o.limits?.agentSocketsPerSponsor ?? 16, sponsorOpRate: o.limits?.sponsorOpRate ?? 120, sponsorOpBurst: o.limits?.sponsorOpBurst ?? 240 };
    this.mutant = o.mutant ?? {};
    this.now = o.now ?? (() => Date.now());
    this.random = o.random ?? ((b) => globalThis.crypto.getRandomValues(b));
  }

  /** WebSocket accept: `GET /v1/ws?room=<b64u>`. */
  connect(roomB64u: string): Socket {
    const { client, onClientSend, onClientClose } = socketPair();
    const room = this.rooms.get(roomB64u);
    if (!room) { client._recv(W.encodeFrame(W.FT.ERROR, 0, W.encodeError(ERR.NO_ROOM, "room not found"))); client._closed(1008); return client; }
    const conn: Conn = {
      id: this.nextId++, room, authed: false, role: 0, chain: [], sentCaps: new Set(), open: true,
      deliver: (f) => { for (const g of this.outFilter(conn.id, room.roomId, f)) client._recv(g); },
      kill: (code) => { if (!conn.open) return; conn.open = false; this.conns.delete(conn); this.left(conn); client._closed(code); },
      opTokens: 120, ephTokens: 60, lastRefill: this.now(),
    };
    this.conns.add(conn);
    onClientSend((f) => { if (conn.open) this.onFrame(conn, f); });
    onClientClose(() => { if (!conn.open) return; conn.open = false; this.conns.delete(conn); this.left(conn); });
    const nonce = new Uint8Array(32); this.random(nonce);
    (conn as Conn & { nonce: Uint8Array }).nonce = nonce;
    conn.deliver(W.encodeFrame(W.FT.AUTH_CHALLENGE, room.curEpoch, W.encodeAuthChallenge({
      nonce, curEpoch: room.curEpoch, headSeq: room.headSeq, headHash: room.headHash,
      activeCkptId: room.active ?? zeros(16), activeCkptSeq: room.active ? room.ckpts.get(key(room.active))!.coversSeq : 0n, adminPub: room.adminPub,
    })));
    return client;
  }

  /** PEER_GONE (0.2.4): the last authed socket of a cap left the room; the other authed sockets are told */
  private left(c: Conn) {
    if (!c.authed || !c.capId) return;
    const k = key(c.capId);
    const peers = [...this.conns].filter((o) => o.room === c.room && o.authed);
    if (peers.some((o) => key(o.capId!) === k)) return;
    for (const o of peers) this.send(o, W.FT.PEER_GONE, c.capId);
  }
  private send(c: Conn, type: number, body: Uint8Array, reqId = 0, epoch = c.room.curEpoch) { if (c.open) c.deliver(W.encodeFrame(type, epoch, body, reqId)); }
  private error(c: Conn, code: number, msg: string, reqId = 0) {
    this.stats.errors.push({ code, connId: c.id });
    this.send(c, W.FT.ERROR, W.encodeError(code, msg), reqId);
    if (CLOSING.has(code)) c.kill(4000 + code);
  }

  /** Test tap: every frame a client sends, before any check (KILL-07 nonce census). */
  inTap: ((connId: number, frame: Uint8Array) => void) | null = null;
  private onFrame(c: Conn, msg: Uint8Array) {
    this.inTap?.(c.id, msg);
    if (!c.authed && msg.length > W.PREAUTH_FRAME_MAX) { c.kill(1009); return; }
    let f: W.Frame;
    try { f = W.decodeFrame(msg); }
    catch (e) {
      const code = e instanceof W.WireError ? (e.code === "UNSUPPORTED_VERSION" ? ERR.UNSUPPORTED : e.code === "FRAME_TOO_LARGE" ? ERR.TOO_LARGE : ERR.BAD_FRAME) : ERR.BAD_FRAME;
      if (!c.authed) { c.kill(1002); return; }
      const reqId = msg.length >= 16 ? new DataView(msg.buffer, msg.byteOffset).getUint32(12) : 0;
      this.error(c, code, "bad frame", reqId); return;
    }
    if (!c.authed) { if (f.type !== W.FT.AUTH_RESPONSE) { c.kill(1002); return; } this.onAuth(c, f); return; }
    // ws.rs: a live socket ends with ERROR 2 at the earliest expiry of the chain it authenticated with (the real relay
    // on a timer; here at the socket's next frame, and an idle client PINGs within PING_IDLE_MS)
    if (c.expS !== undefined && BigInt(Math.floor(this.now() / 1000)) >= c.expS) { this.error(c, ERR.AUTH_FAILED, "expired"); c.kill(4000 + ERR.AUTH_FAILED); return; }
    try { this.dispatch(c, f); }
    catch (e) { this.error(c, e instanceof W.WireError && e.code === "FRAME_TOO_LARGE" ? ERR.TOO_LARGE : ERR.BAD_FRAME, String((e as Error).message ?? e), f.requestId); }
  }

  private revokedFn(room: Room) { return (id: Uint8Array) => room.revoked.has(key(id)); }

  private onAuth(c: Conn, f: W.Frame) {
    const room = c.room;
    let a: W.AuthResponse;
    try { a = W.decodeAuthResponse(f.body); } catch { this.error(c, ERR.BAD_FRAME, "auth"); return; }
    let v: ReturnType<typeof C.verifyChain>;
    try { v = C.verifyChain(a.certs, { roomId: room.roomId, adminPub: room.adminPub, revoked: this.revokedFn(room) }); }
    catch (e) { this.error(c, String(e).includes("revoked") ? ERR.REVOKED : ERR.AUTH_FAILED, "chain"); return; }
    const nowS = BigInt(Math.floor(this.now() / 1000));
    for (const cert of v.certs) if (cert.expiresAt !== 0n && nowS >= cert.expiresAt) { this.error(c, ERR.AUTH_FAILED, "expired"); return; }
    if (v.leaf.minEpoch > room.curEpoch) { this.error(c, ERR.AUTH_FAILED, "min_epoch"); return; }
    const nonce = (c as Conn & { nonce: Uint8Array }).nonce;
    if (!C.edVerify(v.leaf.subjectPub, C.authProofMsg(room.roomId, nonce, room.curEpoch), a.proofSig)) { this.error(c, ERR.AUTH_FAILED, "proof"); return; }
    // NEG-23: the first chain stored for a cap_id is the only one it joins with (E-A1 conflicting chain, ERROR 2)
    const known0 = room.caps.get(key(v.leaf.capId));
    // P0-5: an ADMIN's renewal of a claimed Edit link (only a later expiry differs) is taken and stored
    const renewal = !!known0 && C.isRenewal(known0, a.certs) && v.leaf.expiresAt > W.decodeCapCert(known0[0]!).expiresAt;
    if (known0 && !renewal && (known0.length !== a.certs.length || known0.some((x, i) => !eq(x, a.certs[i]!)))) { this.error(c, ERR.AUTH_FAILED, "conflicting chain"); return; }
    const isAgent = (v.leaf.flags & 2) !== 0;
    const sponsor = key(a.certs.length === 1 ? room.adminPub : v.leaf.issuerPub);
    // E-A2: at most agentSocketsPerSponsor live agent sockets per sponsor (ERROR 12)
    if (isAgent && [...this.conns].filter((o) => o !== c && o.room === room && o.authed && o.isAgent && o.sponsor === sponsor).length >= this.limits.agentSocketsPerSponsor) {
      this.error(c, ERR.QUOTA, "agent sockets per sponsor"); c.kill(4000 + ERR.QUOTA); return;
    }
    // 2.5.1: a sponsored leaf whose peer tag equals a different cap's is refused (ERROR 2)
    let tags = this.capTags.get(room); if (!tags) { tags = new Map(); for (const k of room.caps.keys()) if (!tags.has(tag32(unhexKey(k)))) tags.set(tag32(unhexKey(k)), k); this.capTags.set(room, tags); }
    const tg = tag32(v.leaf.capId), sponsored = a.certs.length === 2 && W.decodeCapCert(a.certs[1]!).role !== 4;
    if (sponsored && tags.has(tg) && tags.get(tg) !== key(v.leaf.capId)) { this.error(c, ERR.AUTH_FAILED, "peer tag collision"); return; }
    if (!tags.has(tg)) tags.set(tg, key(v.leaf.capId));
    c.authed = true; c.capId = v.leaf.capId; c.role = v.role; c.chain = a.certs; c.isAgent = isAgent; c.sponsor = sponsor;
    for (const cert of v.certs) if (cert.expiresAt !== 0n && (c.expS === undefined || cert.expiresAt < c.expS)) c.expS = cert.expiresAt;
    room.caps.set(key(v.leaf.capId), a.certs);
    // plan
    let plan = 1;
    const known = a.lastSeq === 0n ? zeros(32) : room.chainAt.get(a.lastSeq);
    if (a.lastSeq > room.headSeq || (known && !eq(known, a.lastHash))) plan = 3;
    const act = room.active ? room.ckpts.get(key(room.active)) : undefined;
    const verified = act && act.status === 2 ? act : undefined;
    if (plan !== 3 && room.trimThrough > 0n && a.lastSeq < room.trimThrough && a.lastSeq > 0n) {
      this.send(c, W.FT.AUTH_OK, W.encodeAuthOk({ connId: c.id, role: c.role, syncPlan: 2 }));
      this.error(c, ERR.ANCHOR_PRUNED, "anchor pruned"); return;
    }
    if (plan !== 3 && verified && a.lastSeq < verified.coversSeq && room.prunedThrough >= a.lastSeq + 1n) plan = 2;
    else if (plan !== 3 && verified && a.lastSeq < verified.coversSeq) plan = 2;
    this.send(c, W.FT.AUTH_OK, W.encodeAuthOk({ connId: c.id, role: c.role, syncPlan: plan }));
    if (plan === 3) { this.sendStampsAndDone(c); return; }
    if (plan === 2 && verified) {
      const rot = room.log.filter((r) => r.entryType === 0x50 && r.seq <= verified.coversSeq);
      const tail = room.log.filter((r) => r.seq > verified.coversSeq);
      // 5.19: CAP_CERTS for every cap with an entry in what follows; the checkpoint author's cap counts (its header
      // signature is verified against it), even when no sequenced entry of that cap follows.
      this.sendCapsFor(c, [{ capId: W.decodeCkptHeader(verified.header).authorCapId } as LogRow, ...rot, ...tail]);
      this.send(c, W.FT.SYNC_CHECKPOINT, W.encodeSyncCheckpoint({ status: 2, header: verified.header, authorSig: verified.sig }));
      if (rot.length) this.sendBatches(c, rot, false);
      this.sendBatches(c, tail, false);
    } else {
      const tail = room.log.filter((r) => r.seq > a.lastSeq);
      this.sendBatches(c, tail, true);
    }
    this.sendStampsAndDone(c);
  }

  private sendStampsAndDone(c: Conn) {
    for (const s of c.room.stamps.values()) this.send(c, W.FT.STAMP_FANOUT, s);
    this.send(c, W.FT.SYNC_DONE, W.encodeSyncDone(c.room.headSeq, c.room.headHash));
  }
  private sendCapsFor(c: Conn, rows: LogRow[]) {
    const chains: Uint8Array[][] = [];
    for (const r of rows) {
      if (!r.capId) continue;
      const k = key(r.capId);
      if (c.sentCaps.has(k)) continue;
      const ch = c.room.caps.get(k);
      c.sentCaps.add(k);
      if (ch) chains.push(ch);
    }
    if (chains.length) this.send(c, W.FT.CAP_CERTS, W.encodeCapCerts(chains));
  }
  private seqEntry(r: LogRow): W.SequencedEntry { return { seq: r.seq, prevChainHash: r.prevChainHash, chainHash: r.chainHash, tsMs: r.tsMs, entryType: r.entryType, epoch: r.epoch, entry: r.entry }; }
  private sendBatches(c: Conn, rows: LogRow[], caps: boolean) {
    if (caps) this.sendCapsFor(c, rows);
    let batch: LogRow[] = []; let size = 0;
    const flush = () => { if (batch.length) this.send(c, W.FT.OP_BATCH, W.encodeOpBatch(batch.map((r) => this.seqEntry(r)))); batch = []; size = 0; };
    for (const r of rows) {
      const n = 93 + r.entry.length;
      if (batch.length && (batch.length >= 512 || size + n > 8 * 1024 * 1024)) flush();
      batch.push(r); size += n;
    }
    flush();
  }

  private refill(c: Conn) {
    const t = this.now(); const dt = (t - c.lastRefill) / 1000; c.lastRefill = t;
    c.opTokens = Math.min(120, c.opTokens + dt * 60); c.ephTokens = Math.min(60, c.ephTokens + dt * 30);
  }

  private dispatch(c: Conn, f: W.Frame) {
    const room = c.room;
    switch (f.type) {
      case W.FT.PING: this.send(c, W.FT.PONG, f.body); return;
      case W.FT.PONG: return;
      case W.FT.SYNC_REQ: {
        const s = W.decodeSyncReq(f.body);
        if (room.trimThrough > 0n && s.sinceSeq < room.trimThrough) { this.error(c, ERR.ANCHOR_PRUNED, "anchor pruned", f.requestId); return; }
        if (s.sinceSeq < room.prunedThrough) { this.error(c, ERR.ANCHOR_PRUNED, "pruned", f.requestId); return; }
        // driver 19:40 Q2: a since point that is not on our chain gets SYNC_DONE alone (the client decides: 5.8)
        const at = s.sinceSeq === 0n ? zeros(32) : room.chainAt.get(s.sinceSeq);
        if (s.sinceSeq > room.headSeq || (at && !eq(at, s.sinceHash))) { this.send(c, W.FT.SYNC_DONE, W.encodeSyncDone(room.headSeq, room.headHash), f.requestId); return; }
        this.sendBatches(c, room.log.filter((r) => r.seq > s.sinceSeq), true);
        this.send(c, W.FT.SYNC_DONE, W.encodeSyncDone(room.headSeq, room.headHash));
        return;
      }
      case W.FT.CAP_QUERY: {
        const ids = W.decodeCapQuery(f.body);
        const chains: Uint8Array[][] = [];
        if (ids.length === 0) { for (const ch of room.caps.values()) if (!ch.some((x) => room.revoked.has(key(W.decodeCapCert(x).capId)))) chains.push(ch); }
        else for (const id of ids) { const ch = room.caps.get(key(id)); if (ch) chains.push(ch); }
        for (const ch of chains) c.sentCaps.add(key(W.decodeCapCert(ch[0]).capId));
        this.send(c, W.FT.CAP_CERTS, W.encodeCapCerts(chains), f.requestId);   // echoes the query (driver 2026-11-30, plain 9)
        return;
      }
      case W.FT.OP_DELTA: case W.FT.OP_COMMENT: return this.onOp(c, f);
      case W.FT.EPHEMERAL: {
        if (f.epoch !== room.curEpoch) return;
        const e = W.decodeEphemeral(f.body);
        if (!eq(e.capId, c.capId!)) return; // NEG-08b
        this.refill(c); if (c.ephTokens < 1) return; c.ephTokens -= 1;
        for (const o of this.conns) if (o !== c && o.room === room && o.authed) this.send(o, W.FT.EPHEMERAL, f.body, 0, f.epoch);
        return;
      }
      case W.FT.STAMP_PUT: {
        if (c.role < 3 || this.isLinkConn(c)) { this.error(c, ERR.CAP_DENIED, "stamp role", f.requestId); return; }
        if (f.epoch !== room.curEpoch) { this.error(c, ERR.EPOCH_STALE, "epoch", f.requestId); return; }
        const s = W.decodeStampRecord(f.body);
        const k = key(cat(s.deviceTag, s.fileTag, Uint8Array.of(s.slot)));
        const dev = new Set([...room.stamps.keys()].map((x) => x.slice(0, 32)));
        const fil = new Set([...room.stamps.keys()].map((x) => x.slice(32, 64)));
        if ((!dev.has(key(s.deviceTag)) && dev.size >= 64) || (!fil.has(key(s.fileTag)) && fil.size >= 20000)) { this.error(c, ERR.QUOTA, "stamp quota", f.requestId); return; }
        room.stamps.set(k, f.body);
        for (const o of this.conns) if (o !== c && o.room === room && o.authed) this.send(o, W.FT.STAMP_FANOUT, f.body);
        return;
      }
      case W.FT.EPOCH_ROTATE: return this.onRotate(c, f);
      // E-A3: an agent key never commits, attests or disputes a checkpoint (ERROR 1); its attest is never counted
      case W.FT.CHECKPOINT_COMMIT: if (c.isAgent && !this.mutant.agentCheckpointQuorum) { this.error(c, ERR.CAP_DENIED, "agent checkpoint", f.requestId); return; } return this.onCommit(c, f);
      case W.FT.CHECKPOINT_ATTEST: case W.FT.CHECKPOINT_DISPUTE: if (c.isAgent && !this.mutant.agentCheckpointQuorum) { this.error(c, ERR.CAP_DENIED, "agent checkpoint", f.requestId); return; } return this.onAttest(c, f);
      default: this.error(c, ERR.BAD_FRAME, "unexpected frame", f.requestId);
    }
  }
  private isLinkConn(c: Conn) { return (W.decodeCapCert(c.chain[0]).flags & 1) === 1 && c.role < 3 ? true : false; }

  private append(room: Room, entryType: number, epoch: number, entry: Uint8Array, opId?: Uint8Array, capId?: Uint8Array): LogRow {
    const seq = room.headSeq + 1n;
    const ch = C.chainHash(room.headHash, seq, epoch, entryType, entry);
    const row: LogRow = { seq, epoch, entryType, opId, capId, chainHash: ch, prevChainHash: room.headHash, tsMs: BigInt(this.now()), entry };
    room.log.push(row); room.headSeq = seq; room.headHash = ch; room.chainAt.set(seq, ch);
    if (opId) room.opIds.set(key(opId), seq);
    this.stats.persistedBytes += entry.length;
    return row;
  }
  private fanout(room: Room, row: LogRow, except?: Conn) {
    for (const o of this.conns) {
      if (o === except || o.room !== room || !o.authed) continue;
      this.sendCapsFor(o, [row]);
      this.send(o, W.FT.OP_FANOUT, W.encodeSeqEntry(this.seqEntry(row)), 0, row.entryType === 0x50 ? row.epoch : room.curEpoch);
    }
  }

  private onOp(c: Conn, f: W.Frame) {
    const room = c.room;
    const need = f.type === W.FT.OP_DELTA ? 3 : 2;
    if (c.role < need) { this.error(c, ERR.CAP_DENIED, "capability denied", f.requestId); return; }
    if (f.epoch !== room.curEpoch) { this.error(c, ERR.EPOCH_STALE, "epoch stale", f.requestId); return; }
    const op = W.decodeClientOp(f.body);
    // P0-3 tail recovery: a member may re-upload another member's signed op bytes verbatim
    // (the op is self-authenticating). The author's own chain must back the signature.
    const reupload = !eq(op.capId, c.capId!);
    let authorLeaf = W.decodeCapCert(c.chain[0]);
    if (reupload) {
      const achain = room.caps.get(key(op.capId));
      if (!achain) { this.error(c, ERR.CAP_DENIED, "unknown author cap", f.requestId); return; }
      authorLeaf = W.decodeCapCert(achain[0]);
      if (!eq(authorLeaf.capId, op.capId) || authorLeaf.role < need) { this.error(c, ERR.CAP_DENIED, "author role", f.requestId); return; }
      // every cert of the author's chain, as relay/src/room.rs check_chain_current: a leaf whose issuing ADMIN is revoked is void
      if (achain.some((cb) => room.revoked.has(key(W.decodeCapCert(cb).capId)))) { this.error(c, ERR.REVOKED, "author revoked", f.requestId); return; }
    }
    if (!C.checkParents(op.parents)) { this.error(c, ERR.BAD_FRAME, "parents", f.requestId); return; }
    this.refill(c); if (c.opTokens < 1) { this.error(c, ERR.RATE, "rate", f.requestId); return; }
    // AINV-06: one op bucket per sponsor across all of its agents (E-A2)
    let sb: { tokens: number; last: number } | undefined;
    if (c.isAgent) {
      let m = this.sponsorBuckets.get(room); if (!m) { m = new Map(); this.sponsorBuckets.set(room, m); }
      sb = m.get(c.sponsor!); if (!sb) { sb = { tokens: this.limits.sponsorOpBurst, last: this.now() }; m.set(c.sponsor!, sb); }
      const t = this.now(); sb.tokens = Math.min(this.limits.sponsorOpBurst, sb.tokens + ((t - sb.last) / 1000) * this.limits.sponsorOpRate); sb.last = t;
      if (sb.tokens < 1) { this.error(c, ERR.RATE, "sponsor rate", f.requestId); return; }
    }
    c.opTokens -= 1; if (sb) sb.tokens -= 1;
    try { C.verifyOpSig(f.body, f.type, room.roomId, f.epoch, authorLeaf.subjectPub); } catch { this.error(c, ERR.AUTH_FAILED, "op signature", f.requestId); return; }
    const dup = room.opIds.get(key(op.opId));
    if (dup !== undefined) { this.send(c, W.FT.OP_ACK, W.encodeOpAck({ opId: op.opId, seq: dup, chainHash: room.chainAt.get(dup)! }), f.requestId); return; }
    const row = this.append(room, f.type, f.epoch, f.body, op.opId, op.capId);
    this.send(c, W.FT.OP_ACK, W.encodeOpAck({ opId: op.opId, seq: row.seq, chainHash: row.chainHash }), f.requestId);
    this.fanout(room, row, c);
  }

  private adminLike(room: Room, pub: Uint8Array): boolean {
    if (eq(pub, room.adminPub)) return true;
    for (const ch of room.caps.values()) {
      try { const v = C.verifyChain(ch, { roomId: room.roomId, adminPub: room.adminPub, revoked: this.revokedFn(room) }); if (v.role === 4 && eq(v.leaf.subjectPub, pub)) return true; } catch { /* skip */ }
    }
    return false;
  }

  private onRotate(c: Conn, f: W.Frame) {
    const room = c.room;
    if (c.role < 4) { this.error(c, ERR.CAP_DENIED, "rotate role", f.requestId); return; }
    let rec: W.EpochRecord;
    try { rec = C.verifyEpochRecord(f.body); } catch (e) { this.error(c, String(e).includes("SIG") ? ERR.AUTH_FAILED : ERR.BAD_FRAME, "record", f.requestId); return; }
    if (!this.adminLike(room, rec.issuerPub) || !eq(rec.roomId, room.roomId)) { this.error(c, ERR.AUTH_FAILED, "issuer", f.requestId); return; }
    if (rec.newEpoch !== room.curEpoch + 1 || f.epoch !== rec.newEpoch) { this.error(c, ERR.EPOCH_STALE, "new_epoch", f.requestId); return; }
    if (!eq(rec.prevRecordHash, room.lastRecordHash)) { this.error(c, ERR.CAS, "prev_record_hash", f.requestId); return; }   // driver 19:40 Q3: 6, socket stays open
    const row = this.append(room, 0x50, rec.newEpoch, f.body, undefined, c.capId);
    room.curEpoch = rec.newEpoch; room.lastRecordHash = C.sha256(f.body);
    for (const id of rec.revoked) room.revoked.set(key(id), row.seq);
    if (rec.trim) room.trimThrough = row.seq;
    this.send(c, W.FT.OP_ACK, W.encodeOpAck({ opId: zeros(16), seq: row.seq, chainHash: row.chainHash }), f.requestId);
    this.fanout(room, row, c);
    // close sockets whose chain holds a revoked cap (within 100 ms; immediately here)
    for (const o of [...this.conns]) {
      if (o.room !== room || !o.authed) continue;
      if (o.chain.some((cb) => room.revoked.has(key(W.decodeCapCert(cb).capId)))) this.error(o, ERR.REVOKED, "revoked");
    }
  }

  private onCommit(c: Conn, f: W.Frame) {
    const room = c.room;
    if (c.role < 3) { this.error(c, ERR.CAP_DENIED, "commit role", f.requestId); return; }
    if (f.epoch !== room.curEpoch) { this.error(c, ERR.EPOCH_STALE, "epoch", f.requestId); return; }
    const cc = W.decodeCkptCommit(f.body);
    const h = W.decodeCkptHeader(cc.header);
    const blob = room.ckptBlobs.get(key(h.checkpointId));
    const leaf = W.decodeCapCert(c.chain[0]);
    const prevOk = room.active ? eq(h.prevCheckpointId, room.active) : eq(h.prevCheckpointId, zeros(16));
    const ok = prevOk && eq(h.roomId, room.roomId) && h.coversSeq <= room.headSeq && h.coversSeq >= 1n && eq(h.authorCapId, c.capId!)
      && eq(room.chainAt.get(h.coversSeq) ?? zeros(1), h.coversChainHash) && !!blob && BigInt(blob.data.length) === h.blobLen
      && eq(C.sha256(blob.data), h.blobSha256) && C.verifyCkptHeader(leaf.subjectPub, cc.header, cc.authorSig) && !room.ckpts.has(key(h.checkpointId));
    if (!ok) { this.error(c, ERR.CAS, "cas conflict", f.requestId); return; }
    const status = c.role === 4 ? 2 : 1;
    const ck: Ckpt = { id: h.checkpointId, prev: h.prevCheckpointId, epoch: h.epoch, coversSeq: h.coversSeq, header: cc.header, sig: cc.authorSig, status, verifiedMs: status === 2 ? this.now() : 0, authorCap: h.authorCapId, attests: new Map() };
    room.ckpts.set(key(h.checkpointId), ck);
    if (status === 2 && room.active) room.prevVerified = room.active;
    room.active = h.checkpointId;
    // driver ruling 2026-11-30: every other live socket gets the header first, so live peers can check covers_chain_hash
    // against their own chain, show the committer's safety fingerprint and attest without reconnecting
    const sc = W.encodeSyncCheckpoint({ status, header: cc.header, authorSig: cc.authorSig });
    for (const o of this.conns) if (o !== c && o.room === room && o.authed) this.send(o, W.FT.SYNC_CHECKPOINT, sc);
    this.broadcast(room, W.FT.CHECKPOINT_STATUS, W.encodeCkptStatus(h.checkpointId, status));
  }
  private onAttest(c: Conn, f: W.Frame) {
    const room = c.room; const dispute = f.type === W.FT.CHECKPOINT_DISPUTE;
    if (c.role < 3) { this.error(c, ERR.CAP_DENIED, "attest role", f.requestId); return; }
    if (f.epoch !== room.curEpoch) { this.error(c, ERR.EPOCH_STALE, "epoch", f.requestId); return; }
    const a = W.decodeAttest(f.body);
    if (!eq(a.capId, c.capId!)) { this.error(c, ERR.CAP_DENIED, "cap mismatch", f.requestId); return; }
    const leaf = W.decodeCapCert(c.chain[0]);
    if (!C.verifyAttest(leaf.subjectPub, dispute, room.roomId, a)) { this.error(c, ERR.AUTH_FAILED, "attest sig", f.requestId); return; }
    const ck = room.ckpts.get(key(a.checkpointId));
    if (!ck || eq(ck.authorCap, a.capId)) return;
    ck.attests.set(key(a.capId), dispute ? (c.role === 4 ? 3 : 2) : 1);
    const disputes = [...ck.attests.values()].filter((x) => x >= 2);
    if (dispute && (disputes.includes(3) || disputes.length >= 2) && ck.status !== 3) {
      ck.status = 3;
      if (room.active && eq(room.active, ck.id)) room.active = ck.prev.every((x) => x === 0) ? null : ck.prev;
      this.broadcast(room, W.FT.CHECKPOINT_STATUS, W.encodeCkptStatus(ck.id, 3));
      return;
    }
    if (!dispute && ck.status === 1 && [...ck.attests.values()].some((x) => x === 1)) {
      ck.status = 2; ck.verifiedMs = this.now();
      this.broadcast(room, W.FT.CHECKPOINT_STATUS, W.encodeCkptStatus(ck.id, 2));
    }
  }
  private broadcast(room: Room, type: number, body: Uint8Array) { for (const o of this.conns) if (o.room === room && o.authed) this.send(o, type, body); }

  /** Pruning (5.11): ops with seq <= covers_seq are deleted 24 h after VERIFIED. 0x50 entries are never pruned. */
  prune(roomB64u: string) {
    const room = this.rooms.get(roomB64u)!;
    const act = room.active ? room.ckpts.get(key(room.active)) : undefined;
    if (!act || act.status !== 2 || this.now() - act.verifiedMs < 86400000) return 0;
    const before = room.log.length;
    room.log = room.log.filter((r) => r.seq > act.coversSeq || r.entryType === 0x50);
    room.prunedThrough = act.coversSeq;
    return before - room.log.length;
  }

  // ---------- HTTP (5.15) ----------
  async http(req: HttpReq): Promise<HttpRes> {
    const json = (status: number, o: unknown): HttpRes => ({ status, headers: { "content-type": "application/json" }, body: A(JSON.stringify(o)) });
    const u = new URL(req.url, "http://relay");
    const p = u.pathname;
    if (req.method === "GET" && p === "/v1/health") return json(200, { ok: true, version: "mem-0.1" });
    if (req.method === "POST" && p === "/v1/rooms") {
      const r = req.body && req.body.length === 128 ? C.verifyRoomCreate(req.body) : null;
      if (!r) return json(400, { error: "BAD_REQUEST" });
      const k = b64u(r.roomId);
      if (this.rooms.has(k)) return json(409, { error: "EXISTS" });
      this.rooms.set(k, this.newRoom(r.roomId, r.adminPub));
      return json(201, {});
    }
    const boxGet = /^\/v1\/box\/([A-Za-z0-9_-]+)$/.exec(p);
    if (boxGet && req.method === "GET") {
      // single-use claim (B5): the lookup key is the capability; the box is burned atomically with the read
      for (const room of this.rooms.values()) {
        const b = room.boxes.get(boxGet[1]!);
        if (b) { room.boxes.delete(boxGet[1]!); return { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(b.length) }, body: b }; }
      }
      return json(404, { error: "LINK_SPENT" });
    }
    if (boxGet && req.method === "POST") {
      // P1-7 nonce claim: the first POST claims; the same nonce reads the box again for 10 min, any other gets 404
      if (!req.body || req.body.length !== 16) return json(400, {});
      const n = key(req.body), lk = boxGet[1]!;
      for (const room of this.rooms.values()) {
        const b = room.boxes.get(lk);
        if (b) { room.boxes.delete(lk); room.boxClaims.set(lk, { nonce: n, at: this.now(), body: b }); return { status: 200, headers: { "content-type": "application/octet-stream" }, body: b }; }
        const cl = room.boxClaims.get(lk);
        if (cl && cl.nonce === n && this.now() < cl.at + 600_000) return { status: 200, headers: { "content-type": "application/octet-stream" }, body: cl.body };
      }
      return json(404, { error: "LINK_SPENT" });
    }
    const blobM = /^\/v1\/blob\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/.exec(p);
    if (blobM) {
      const room = this.rooms.get(blobM[1]); if (!room) return json(404, {});
      const exp = Number(u.searchParams.get("exp")); const sig = u.searchParams.get("sig") ?? "";
      const want = room.presigned.get(`${req.method}:${blobM[2]}:${exp}:${sig}`);
      if (want === undefined || exp * 1000 < this.now()) return json(403, { error: "FORBIDDEN" });
      if (req.method === "PUT") { const b = req.body ?? new Uint8Array(); if (b.length !== want) return json(400, {}); room.blobs.set(blobM[2], b); return json(201, {}); }
      const b = room.blobs.get(blobM[2]); if (!b) return json(404, {});
      return { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(b.length) }, body: b };
    }
    const m = /^\/v1\/rooms\/([A-Za-z0-9_-]+)\/(checkpoints\/([A-Za-z0-9_-]+)|blobs\/presign-put|blobs\/presign-get|box\/([A-Za-z0-9_-]+))$/.exec(p);
    if (!m || u.search || p.includes("%")) return json(m ? 400 : 404, {});
    const room = this.rooms.get(m[1]); if (!room) return json(404, { error: "ROOM_NOT_FOUND" });
    const body = req.body ?? new Uint8Array();
    const hdr = (n: string) => req.headers[n] ?? req.headers[n.toLowerCase()];
    let leaf: W.CapCert, role: number;
    try {
      const auth = C.parseHttpAuth(hdr("Authorization") ?? "");
      const certs = W.decodeChain(unb64u(hdr("X-OBRE1-Chain") ?? ""));
      const cs = unb64u(hdr("X-OBRE1-Content-SHA256") ?? "");
      let v: ReturnType<typeof C.verifyChain>;
      try { v = C.verifyChain(certs, { roomId: room.roomId, adminPub: room.adminPub, revoked: this.revokedFn(room) }); }
      catch (e) { return json(String(e).includes("revoked") ? 403 : 401, {}); }
      leaf = v.leaf; role = v.role;
      if (!eq(auth.capId, leaf.capId)) return json(401, {});
      const nowS = BigInt(Math.floor(this.now() / 1000));
      const skew = auth.ts > nowS ? auth.ts - nowS : nowS - auth.ts;
      if (skew > 300n) return json(401, {});
      if (!C.edVerify(leaf.subjectPub, C.httpSigMsg(req.method, p, auth.ts, cs), auth.sig)) return json(401, {});
      const rk = `${hex(auth.capId)}.${auth.ts}.${hex(auth.sig)}`;
      if (this.httpReplay.has(rk)) return json(401, { error: "REPLAY" });
      this.httpReplay.set(rk, this.now());
      if (!eq(C.sha256(body), cs)) return json(400, {});
    } catch { return json(401, {}); }
    if (m[4]) {
      if (req.method !== "PUT") return json(405, {});
      if (role < 3) return json(403, {});
      if (body.length !== 108) return json(400, { error: "BAD_BOX" });
      const lk = m[4]!;
      if (room.boxes.has(lk)) return json(409, {});
      room.boxes.set(lk, body);
      return json(201, {});
    }
    if (m[3]) {
      const id = m[3];
      if (req.method === "PUT") {
        if (role < 3) return json(403, {});
        if (body.length > 64 * 1024 * 1024) return json(413, {});
        if (room.ckptBlobs.has(key(unb64u(id)))) return json(409, {});
        room.ckptBlobs.set(key(unb64u(id)), { data: body, ms: this.now() });
        return json(201, {});
      }
      if (req.method === "GET") {
        const b = room.ckptBlobs.get(key(unb64u(id)));
        if (!b) return json(404, {});
        return { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(b.data.length) }, body: b.data };
      }
      return json(405, {});
    }
    const reqJ = JSON.parse(new TextDecoder().decode(body)) as { blob_id: string; size?: number };
    const put = m[2] === "blobs/presign-put";
    if (put && role < 3) return json(403, {});
    if (put && (reqJ.size ?? 0) > 200 * 1024 * 1024) return json(413, {});
    if (put && room.blobs.has(reqJ.blob_id)) return json(409, {});
    if (!put && !room.blobs.has(reqJ.blob_id)) return json(404, {});
    const exp = Math.floor(this.now() / 1000) + 300;
    const sb = new Uint8Array(16); this.random(sb); const sig = b64u(sb);
    room.presigned.set(`${put ? "PUT" : "GET"}:${reqJ.blob_id}:${exp}:${sig}`, reqJ.size ?? 0);
    return json(200, { url: `/v1/blob/${m[1]}/${reqJ.blob_id}?exp=${exp}&sig=${sig}`, exp });
  }

  newRoom(roomId: Uint8Array, adminPub: Uint8Array): Room {
    return {
      roomId, adminPub, curEpoch: 0, headSeq: 0n, headHash: zeros(32), log: [], opIds: new Map(), revoked: new Map(), caps: new Map(), ckpts: new Map(),
      active: null, prevVerified: null, stamps: new Map(), blobs: new Map(), ckptBlobs: new Map(), lastRecordHash: zeros(32), prunedThrough: 0n, trimThrough: 0n,
      chainAt: new Map([[0n, zeros(32)]]), presigned: new Map(), boxes: new Map(), boxClaims: new Map(),
    };
  }
  room(roomB64u: string): Room | undefined { return this.rooms.get(roomB64u); }
  /** Deep copy of a room for rollback simulations. */
  snapshotRoom(roomB64u: string): Room {
    const r = this.rooms.get(roomB64u)!;
    return { ...r, log: [...r.log], opIds: new Map(r.opIds), revoked: new Map(r.revoked), caps: new Map(r.caps), ckpts: new Map(r.ckpts), stamps: new Map(r.stamps), chainAt: new Map(r.chainAt), blobs: new Map(r.blobs), ckptBlobs: new Map(r.ckptBlobs), presigned: new Map(r.presigned), boxes: new Map(r.boxes), boxClaims: new Map(r.boxClaims) };
  }
  restoreRoom(roomB64u: string, r: Room) { this.rooms.set(roomB64u, r); for (const c of this.conns) if (b64u(c.room.roomId) === roomB64u) c.room = r; }
  dropAll(roomB64u?: string) { for (const c of [...this.conns]) if (!roomB64u || b64u(c.room.roomId) === roomB64u) c.kill(1006); }
}
export { cmp };

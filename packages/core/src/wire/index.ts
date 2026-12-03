// OBRE-1 v1 wire codec (contracts/obre1-v1.json, SPEC 5.1). The only module that knows byte layouts.
import { Reader, WireError, cat, u8, u16, u32, u64 } from "../util/bytes.js";
export { WireError } from "../util/bytes.js";

export const FT = {
  AUTH_CHALLENGE: 0x01, AUTH_RESPONSE: 0x02, AUTH_OK: 0x03, PING: 0x04, PONG: 0x05, ERROR: 0x06, SYNC_REQ: 0x07,
  OP_BATCH: 0x08, SYNC_CHECKPOINT: 0x09, SYNC_DONE: 0x0a, CAP_CERTS: 0x0b, OP_DELTA: 0x10, OP_COMMENT: 0x11,
  OP_ACK: 0x12, OP_FANOUT: 0x13, CAP_QUERY: 0x14, EPHEMERAL: 0x20, PEER_GONE: 0x21, CHECKPOINT_COMMIT: 0x30, CHECKPOINT_ATTEST: 0x31,
  CHECKPOINT_DISPUTE: 0x32, CHECKPOINT_STATUS: 0x33, STAMP_PUT: 0x40, STAMP_FANOUT: 0x41, EPOCH_ROTATE: 0x50,
} as const;
const KNOWN = new Set<number>(Object.values(FT));

/** Exact body sizes (SPEC 5.1 B16). */
export const FIXED_BODY: Record<number, number> = {
  0x01: 132, 0x03: 6, 0x04: 8, 0x05: 8, 0x07: 40, 0x09: 278, 0x0a: 40, 0x12: 56, 0x20: 184, 0x21: 16, 0x30: 277, 0x31: 128, 0x32: 128, 0x33: 17,
};
/** Maximum body sizes (SPEC 5.1 B16). */
export const MAX_BODY: Record<number, number> = {
  0x02: 555, 0x06: 1028, 0x40: 1024, 0x41: 1024, 0x14: 2 + 16 * 2000, 0x0b: 8 * 1024 * 1024, 0x50: 262144, 0x10: 1049600, 0x11: 1049600,
  // S2C carriers of sequenced entries (89 B header + one ClientOp): OP_FANOUT holds one; OP_BATCH is 8 MiB plus one oversize entry (body_caps)
  0x13: 89 + 1049600, 0x08: 4 + 8388608 + 89 + 1049600,
};
export const OP_BODY_MAX = 1049600;
export const PREAUTH_FRAME_MAX = 4096;
export const CERT_LEN = 223;
export const CERT_PAYLOAD_LEN = 159;
export const CKPT_HEADER_LEN = 213;

export interface Frame { type: number; epoch: number; requestId: number; body: Uint8Array; suite?: number; flags?: number; version?: number }

export function encodeFrame(type: number, epoch: number, body: Uint8Array, requestId = 0): Uint8Array {
  return cat(u8(1), u8(type), u8(0), u8(1), u32(epoch), u32(body.length), u32(requestId), body);
}

/** Decode one WebSocket message as one frame. Checks version, suite, flags, type and body_len (5.1). */
export function decodeFrame(msg: Uint8Array): Frame {
  if (msg.length < 16) throw new WireError("BAD_FRAME", "short header");
  const r = new Reader(msg);
  const version = r.u8(), type = r.u8(), flags = r.u8(), suite = r.u8();
  const epoch = r.u32(), bodyLen = r.u32(), requestId = r.u32();
  if (version !== 1 || suite !== 1) throw new WireError("UNSUPPORTED_VERSION", `version ${version} suite ${suite}`);
  if (flags !== 0) throw new WireError("BAD_FRAME", "flags");
  if (!KNOWN.has(type)) throw new WireError("BAD_FRAME", `type ${type}`);
  if (bodyLen !== msg.length - 16) throw new WireError("BAD_FRAME", "body_len");
  const fixed = FIXED_BODY[type];
  if (fixed !== undefined && bodyLen !== fixed) throw new WireError("BAD_FRAME", "fixed size");
  const max = MAX_BODY[type];
  if (max !== undefined && bodyLen > max) throw new WireError("FRAME_TOO_LARGE", `type ${type}`);
  return { type, epoch, requestId, body: msg.slice(16) };
}

// ---------- structs ----------

export interface CapCertFields {
  version: number; roomId: Uint8Array; capId: Uint8Array; subjectPub: Uint8Array; subjectKxPub: Uint8Array; role: number;
  minEpoch: number; expiresAt: bigint; flags: number; issuerPub: Uint8Array;
}
export interface CapCert extends CapCertFields { payload: Uint8Array; sig: Uint8Array; bytes: Uint8Array }

export function encodeCapPayload(c: Omit<CapCertFields, "version">): Uint8Array {
  return cat(u8(1), c.roomId, c.capId, c.subjectPub, c.subjectKxPub, u8(c.role), u32(c.minEpoch), u64(c.expiresAt), u8(c.flags), c.issuerPub);
}
export function decodeCapCert(b: Uint8Array): CapCert {
  if (b.length !== CERT_LEN) throw new WireError("BAD_FRAME", "cert length");
  const r = new Reader(b);
  const f: CapCertFields = {
    version: r.u8(), roomId: r.bytes(32), capId: r.bytes(16), subjectPub: r.bytes(32), subjectKxPub: r.bytes(32), role: r.u8(),
    minEpoch: r.u32(), expiresAt: r.u64(), flags: r.u8(), issuerPub: r.bytes(32),
  };
  return { ...f, payload: b.slice(0, CERT_PAYLOAD_LEN), sig: r.bytes(64), bytes: b.slice() };
}
export function encodeChain(certs: Uint8Array[]): Uint8Array { return cat(u8(certs.length), ...certs); }
export function readChain(r: Reader): Uint8Array[] {
  const n = r.u8();
  if (n < 1 || n > 2) throw new WireError("BAD_FRAME", "chain_len");
  const out: Uint8Array[] = [];
  for (let i = 0; i < n; i++) out.push(r.bytes(CERT_LEN));
  return out;
}
export function decodeChain(b: Uint8Array): Uint8Array[] { const r = new Reader(b); const c = readChain(r); r.end(); return c; }

export interface AuthChallenge { nonce: Uint8Array; curEpoch: number; headSeq: bigint; headHash: Uint8Array; activeCkptId: Uint8Array; activeCkptSeq: bigint; adminPub: Uint8Array }
export const encodeAuthChallenge = (a: AuthChallenge) => cat(a.nonce, u32(a.curEpoch), u64(a.headSeq), a.headHash, a.activeCkptId, u64(a.activeCkptSeq), a.adminPub);
export function decodeAuthChallenge(b: Uint8Array): AuthChallenge {
  const r = new Reader(b);
  const o = { nonce: r.bytes(32), curEpoch: r.u32(), headSeq: r.u64(), headHash: r.bytes(32), activeCkptId: r.bytes(16), activeCkptSeq: r.u64(), adminPub: r.bytes(32) };
  r.end(); return o;
}
export interface AuthResponse { certs: Uint8Array[]; proofSig: Uint8Array; lastEpoch: number; lastSeq: bigint; lastHash: Uint8Array }
export const encodeAuthResponse = (a: AuthResponse) => cat(encodeChain(a.certs), a.proofSig, u32(a.lastEpoch), u64(a.lastSeq), a.lastHash);
export function decodeAuthResponse(b: Uint8Array): AuthResponse {
  const r = new Reader(b);
  const o = { certs: readChain(r), proofSig: r.bytes(64), lastEpoch: r.u32(), lastSeq: r.u64(), lastHash: r.bytes(32) };
  r.end(); return o;
}
export interface AuthOk { connId: number; role: number; syncPlan: number }
export const encodeAuthOk = (a: AuthOk) => cat(u32(a.connId), u8(a.role), u8(a.syncPlan));
export function decodeAuthOk(b: Uint8Array): AuthOk { const r = new Reader(b); const o = { connId: r.u32(), role: r.u8(), syncPlan: r.u8() }; r.end(); return o; }

export const encodePing = (nonce: bigint) => u64(nonce);
export function decodePing(b: Uint8Array): bigint { const r = new Reader(b); const v = r.u64(); r.end(); return v; }

export interface ErrorBody { code: number; msg: string }
export function encodeError(code: number, msg: string): Uint8Array { const m = new TextEncoder().encode(msg).slice(0, 1024); return cat(u16(code), u16(m.length), m); }
export function decodeError(b: Uint8Array): ErrorBody {
  const r = new Reader(b); const code = r.u16(); const n = r.u16(); const m = r.bytes(n); r.end();
  return { code, msg: new TextDecoder().decode(m) };
}
export interface SyncReq { sinceSeq: bigint; sinceHash: Uint8Array }
export const encodeSyncReq = (s: SyncReq) => cat(u64(s.sinceSeq), s.sinceHash);
export function decodeSyncReq(b: Uint8Array): SyncReq { const r = new Reader(b); const o = { sinceSeq: r.u64(), sinceHash: r.bytes(32) }; r.end(); return o; }

export interface SequencedEntry { seq: bigint; prevChainHash: Uint8Array; chainHash: Uint8Array; tsMs: bigint; entryType: number; epoch: number; entry: Uint8Array }
export const encodeSeqEntry = (e: SequencedEntry) => cat(u64(e.seq), e.prevChainHash, e.chainHash, u64(e.tsMs), u8(e.entryType), u32(e.epoch), u32(e.entry.length), e.entry);
export function readSeqEntry(r: Reader): SequencedEntry {
  const seq = r.u64(), prevChainHash = r.bytes(32), chainHash = r.bytes(32), tsMs = r.u64(), entryType = r.u8(), epoch = r.u32();
  const n = r.u32();
  if (entryType !== 0x10 && entryType !== 0x11 && entryType !== 0x50) throw new WireError("BAD_FRAME", "entry_type");
  return { seq, prevChainHash, chainHash, tsMs, entryType, epoch, entry: r.bytes(n) };
}
export function decodeSeqEntry(b: Uint8Array): SequencedEntry { const r = new Reader(b); const e = readSeqEntry(r); r.end(); return e; }
export const encodeOpBatch = (es: SequencedEntry[]) => cat(u32(es.length), ...es.map(encodeSeqEntry));
export function decodeOpBatch(b: Uint8Array): SequencedEntry[] {
  const r = new Reader(b); const n = r.u32();
  if (n < 1 || n > 512) throw new WireError("BAD_FRAME", "batch count");
  const out: SequencedEntry[] = [];
  for (let i = 0; i < n; i++) out.push(readSeqEntry(r));
  r.end(); return out;
}

export interface CheckpointHeader {
  epoch: number; roomId: Uint8Array; checkpointId: Uint8Array; prevCheckpointId: Uint8Array; coversSeq: bigint; coversChainHash: Uint8Array;
  keyedStateDigest: Uint8Array; blobId: Uint8Array; blobSha256: Uint8Array; blobLen: bigint; authorCapId: Uint8Array;
}
export const encodeCkptHeader = (h: CheckpointHeader) => cat(u8(1), h.roomId, u32(h.epoch), h.checkpointId, h.prevCheckpointId, u64(h.coversSeq), h.coversChainHash, h.keyedStateDigest, h.blobId, h.blobSha256, u64(h.blobLen), h.authorCapId);
export function decodeCkptHeader(b: Uint8Array): CheckpointHeader {
  const r = new Reader(b);
  if (r.u8() !== 1) throw new WireError("BAD_FRAME", "ckpt version");
  const o = { roomId: r.bytes(32), epoch: r.u32(), checkpointId: r.bytes(16), prevCheckpointId: r.bytes(16), coversSeq: r.u64(), coversChainHash: r.bytes(32), keyedStateDigest: r.bytes(32), blobId: r.bytes(16), blobSha256: r.bytes(32), blobLen: r.u64(), authorCapId: r.bytes(16) };
  r.end(); return o;
}
export interface SyncCheckpoint { status: number; header: Uint8Array; authorSig: Uint8Array }
export const encodeSyncCheckpoint = (s: SyncCheckpoint) => cat(u8(s.status), s.header, s.authorSig);
export function decodeSyncCheckpoint(b: Uint8Array): SyncCheckpoint { const r = new Reader(b); const o = { status: r.u8(), header: r.bytes(213), authorSig: r.bytes(64) }; r.end(); return o; }
export interface CkptCommit { header: Uint8Array; authorSig: Uint8Array }
export const encodeCkptCommit = (c: CkptCommit) => cat(c.header, c.authorSig);
export function decodeCkptCommit(b: Uint8Array): CkptCommit { const r = new Reader(b); const o = { header: r.bytes(213), authorSig: r.bytes(64) }; r.end(); return o; }

export const encodeSyncDone = (seq: bigint, hash: Uint8Array) => cat(u64(seq), hash);
export function decodeSyncDone(b: Uint8Array): { headSeq: bigint; headHash: Uint8Array } { const r = new Reader(b); const o = { headSeq: r.u64(), headHash: r.bytes(32) }; r.end(); return o; }

export const encodeCapCerts = (chains: Uint8Array[][]) => cat(u16(chains.length), ...chains.map(encodeChain));
export function decodeCapCerts(b: Uint8Array): Uint8Array[][] {
  const r = new Reader(b); const n = r.u16(); const out: Uint8Array[][] = [];
  for (let i = 0; i < n; i++) out.push(readChain(r));
  r.end(); return out;
}
export const encodeCapQuery = (ids: Uint8Array[]) => cat(u16(ids.length), ...ids);
export function decodeCapQuery(b: Uint8Array): Uint8Array[] {
  const r = new Reader(b); const n = r.u16(); if (n > 2000) throw new WireError("BAD_FRAME", "cap query n");
  const out: Uint8Array[] = []; for (let i = 0; i < n; i++) out.push(r.bytes(16)); r.end(); return out;
}
export interface OpAck { opId: Uint8Array; seq: bigint; chainHash: Uint8Array }
export const encodeOpAck = (a: OpAck) => cat(a.opId, u64(a.seq), a.chainHash);
export function decodeOpAck(b: Uint8Array): OpAck { const r = new Reader(b); const o = { opId: r.bytes(16), seq: r.u64(), chainHash: r.bytes(32) }; r.end(); return o; }

export interface ClientOpBody { opId: Uint8Array; capId: Uint8Array; lastSeq: bigint; chain16: Uint8Array; parents: Uint8Array[]; nonce: Uint8Array; ctTag: Uint8Array; tCommit: Uint8Array; sig: Uint8Array }
export const encodeClientOp = (o: ClientOpBody) => cat(o.opId, o.capId, u64(o.lastSeq), o.chain16, u8(o.parents.length), ...o.parents, o.nonce, u32(o.ctTag.length), o.ctTag, o.tCommit, o.sig);
export function decodeClientOp(b: Uint8Array): ClientOpBody {
  const r = new Reader(b);
  const opId = r.bytes(16), capId = r.bytes(16); const lastSeq = r.u64(); const chain16 = r.bytes(16); const n = r.u8();
  if (n > 8) throw new WireError("BAD_FRAME", "parents");
  const parents: Uint8Array[] = []; for (let i = 0; i < n; i++) parents.push(r.bytes(32));
  const nonce = r.bytes(24); const ctLen = r.u32();
  if (ctLen < 16) throw new WireError("BAD_FRAME", "ct_len");
  const o = { opId, capId, lastSeq, chain16, parents, nonce, ctTag: r.bytes(ctLen), tCommit: r.bytes(32), sig: r.bytes(64) };
  r.end(); return o;
}
export const encodeOpAad = (ftype: number, roomId: Uint8Array, epoch: number, opId: Uint8Array, capId: Uint8Array, lastSeq: bigint, chain16: Uint8Array, parents: Uint8Array[]) =>
  cat(u8(2), u8(ftype), roomId, u32(epoch), opId, capId, u64(lastSeq), chain16, u8(parents.length), ...parents);

export interface EphemeralBody { capId: Uint8Array; nonce: Uint8Array; ct: Uint8Array }
export const encodeEphemeral = (e: EphemeralBody) => cat(e.capId, e.nonce, e.ct);
export function decodeEphemeral(b: Uint8Array): EphemeralBody { const r = new Reader(b); const o = { capId: r.bytes(16), nonce: r.bytes(24), ct: r.bytes(144) }; r.end(); return o; }

export interface PresencePlain {
  colorIdx: number; shape: number; flags: number; initials: string; name: string; docId: Uint8Array;
  anchorPeer: bigint; anchorCounter: number; anchorSide: number; headPeer: bigint; headCounter: number; ttlMs: number; lastSeq: bigint; chain16: Uint8Array;
  /** P1-5 (0.2.4): per-session tag, 14 bits, so holders of one cap (a View link) are told apart. On the wire: flags
   *  bit 3 set, tag bits 0..3 in flags bits 4..7, bits 4..8 in color_idx bits 3..7, bits 9..13 in shape bits 3..7, all
   *  bits a 0.2.3 receiver masks off; the layout and length are unchanged. */
  tag?: number;
}
export function encodePresencePlain(p: PresencePlain): Uint8Array {
  const name = new TextEncoder().encode(p.name);
  if (name.length > 40) throw new WireError("BAD_FRAME", "name too long");
  const ini = new TextEncoder().encode(p.initials.padEnd(3, " ").slice(0, 3));
  const t = p.tag;
  const color = t === undefined ? p.colorIdx : (p.colorIdx & 7) | (((t >> 4) & 0x1f) << 3);
  const shape = t === undefined ? p.shape : (p.shape & 7) | (((t >> 9) & 0x1f) << 3);
  const flags = t === undefined ? p.flags : (p.flags & 7) | 8 | ((t & 0xf) << 4);
  return cat(u8(color), u8(shape), u8(flags), ini, u8(name.length), name, p.docId, u64(p.anchorPeer), u32(p.anchorCounter), u8(p.anchorSide), u64(p.headPeer), u32(p.headCounter), u16(p.ttlMs), u64(p.lastSeq), p.chain16);
}
export function decodePresencePlain(b: Uint8Array): PresencePlain {
  const r = new Reader(b);
  const colorIdx = r.u8(), shape = r.u8(), flags = r.u8(); const initials = new TextDecoder().decode(r.bytes(3));
  const nl = r.u8(); if (nl > 40) throw new WireError("BAD_FRAME", "name_len");
  const name = new TextDecoder().decode(r.bytes(nl));
  const tag = flags & 8 ? (flags >> 4) | ((colorIdx >> 3) << 4) | ((shape >> 3) << 9) : undefined;
  const o = { colorIdx: colorIdx & 7, shape: shape & 7, flags: flags & 7, ...(tag === undefined ? {} : { tag }), initials, name, docId: r.bytes(16), anchorPeer: r.u64(), anchorCounter: r.u32(), anchorSide: r.u8(), headPeer: r.u64(), headCounter: r.u32(), ttlMs: r.u16(), lastSeq: r.u64(), chain16: r.bytes(16) };
  r.end(); return o;
}

export interface AttestBody { checkpointId: Uint8Array; digest: Uint8Array; capId: Uint8Array; sig: Uint8Array }
export const encodeAttest = (a: AttestBody) => cat(a.checkpointId, a.digest, a.capId, a.sig);
export function decodeAttest(b: Uint8Array): AttestBody { const r = new Reader(b); const o = { checkpointId: r.bytes(16), digest: r.bytes(32), capId: r.bytes(16), sig: r.bytes(64) }; r.end(); return o; }
export const encodeCkptStatus = (id: Uint8Array, status: number) => cat(id, u8(status));
export function decodeCkptStatus(b: Uint8Array): { checkpointId: Uint8Array; status: number } { const r = new Reader(b); const o = { checkpointId: r.bytes(16), status: r.u8() }; r.end(); return o; }

export interface StampRecordBody { deviceTag: Uint8Array; fileTag: Uint8Array; slot: number; nonce: Uint8Array; ctTag: Uint8Array }
export const encodeStampRecord = (s: StampRecordBody) => cat(s.deviceTag, s.fileTag, u8(s.slot), s.nonce, u32(s.ctTag.length), s.ctTag);
export function decodeStampRecord(b: Uint8Array): StampRecordBody {
  const r = new Reader(b); const deviceTag = r.bytes(16), fileTag = r.bytes(16), slot = r.u8();
  if (slot > 3) throw new WireError("BAD_FRAME", "slot");
  const nonce = r.bytes(24); const n = r.u32(); const o = { deviceTag, fileTag, slot, nonce, ctTag: r.bytes(n) }; r.end(); return o;
}

export interface WrapEntry { capId: Uint8Array; ephPub: Uint8Array; nonce: Uint8Array; ct: Uint8Array }
export interface EpochRecordFields {
  roomId: Uint8Array; newEpoch: number; prevRecordHash: Uint8Array; revoked: Uint8Array[]; wraps: WrapEntry[];
  prevKeyBox: { nonce: Uint8Array; ct: Uint8Array }; epochKeySource: number; ext: Uint8Array; issuerPub: Uint8Array;
}
export interface EpochRecord extends EpochRecordFields { unsigned: Uint8Array; sig: Uint8Array; bytes: Uint8Array; trim?: Uint8Array }
export const encodeWrap = (w: WrapEntry) => cat(w.capId, w.ephPub, w.nonce, w.ct);
export function encodeEpochUnsigned(e: EpochRecordFields): Uint8Array {
  return cat(u8(1), e.roomId, u32(e.newEpoch), e.prevRecordHash, u16(e.revoked.length), ...e.revoked, u16(e.wraps.length), ...e.wraps.map(encodeWrap),
    e.prevKeyBox.nonce, e.prevKeyBox.ct, u8(e.epochKeySource), u16(e.ext.length), e.ext, e.issuerPub);
}
/** Parse and check strictness (B27): ascending ids, no wrap for revoked, caps, TLVs fill ext exactly, key source 1. */
export function decodeEpochRecord(b: Uint8Array): EpochRecord {
  const r = new Reader(b);
  if (r.u8() !== 1) throw new WireError("BAD_FRAME", "epoch record version");
  const roomId = r.bytes(32), newEpoch = r.u32(), prevRecordHash = r.bytes(32);
  const nr = r.u16(); if (nr > 2000) throw new WireError("BAD_FRAME", "n_revoked");
  const revoked: Uint8Array[] = []; for (let i = 0; i < nr; i++) revoked.push(r.bytes(16));
  const nw = r.u16(); if (nw > 2000) throw new WireError("BAD_FRAME", "n_wraps");
  const wraps: WrapEntry[] = []; for (let i = 0; i < nw; i++) wraps.push({ capId: r.bytes(16), ephPub: r.bytes(32), nonce: r.bytes(24), ct: r.bytes(48) });
  const prevKeyBox = { nonce: r.bytes(24), ct: r.bytes(48) };
  const epochKeySource = r.u8(); if (epochKeySource !== 1) throw new WireError("BAD_FRAME", "epoch_key_source");
  const extLen = r.u16(); const ext = r.bytes(extLen); const issuerPub = r.bytes(32);
  const unsignedLen = r.p; const sig = r.bytes(64); r.end();
  const asc = (xs: Uint8Array[]) => { for (let i = 1; i < xs.length; i++) { let c = 0; for (let j = 0; j < 16 && c === 0; j++) c = xs[i - 1][j] - xs[i][j]; if (c >= 0) return false; } return true; };
  if (!asc(revoked) || !asc(wraps.map((w) => w.capId))) throw new WireError("BAD_FRAME", "ids not strictly ascending");
  const rk = new Set(revoked.map((x) => x.join(",")));
  if (wraps.some((w) => rk.has(w.capId.join(",")))) throw new WireError("BAD_FRAME", "wrap for revoked cap");
  let trim: Uint8Array | undefined; const seen = new Set<number>();
  const er = new Reader(ext);
  while (er.left > 0) {
    const t = er.u8(); const l = er.u16(); const v = er.bytes(l);
    if (seen.has(t)) throw new WireError("BAD_FRAME", "duplicate TLV"); seen.add(t);
    if (t === 1) trim = v;
  }
  return { roomId, newEpoch, prevRecordHash, revoked, wraps, prevKeyBox, epochKeySource, ext, issuerPub, unsigned: b.slice(0, unsignedLen), sig, bytes: b.slice(), trim };
}

export interface FragmentBody { role: number; epoch: number; kEpoch: Uint8Array; linkSeed?: Uint8Array; adminPub: Uint8Array; certs: Uint8Array[] }
export function encodeFragmentBody(f: FragmentBody): Uint8Array {
  return cat(u8(f.role), u32(f.epoch), f.kEpoch, ...(f.linkSeed ? [f.linkSeed] : []), f.adminPub, encodeChain(f.certs));
}
export function decodeFragmentBody(b: Uint8Array, withLinkSeed: boolean): FragmentBody {
  const r = new Reader(b);
  const o: FragmentBody = { role: r.u8(), epoch: r.u32(), kEpoch: r.bytes(32), linkSeed: withLinkSeed ? r.bytes(32) : undefined, adminPub: r.bytes(32), certs: readChain(r) };
  r.end(); return o;
}
export function encodeCanonVV(entries: Array<[bigint, number]>): Uint8Array {
  const s = [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  return cat(u32(s.length), ...s.map(([p, c]) => cat(u64(p), u32(c))));
}
export function decodeCanonVV(b: Uint8Array): Array<[bigint, number]> {
  const r = new Reader(b); const n = r.u32(); const out: Array<[bigint, number]> = [];
  for (let i = 0; i < n; i++) out.push([r.u64(), r.u32()]); r.end(); return out;
}
export const encodeRoomCreate = (roomId: Uint8Array, adminPub: Uint8Array, sig: Uint8Array) => cat(roomId, adminPub, sig);
export function decodeRoomCreate(b: Uint8Array): { roomId: Uint8Array; adminPub: Uint8Array; sig: Uint8Array } {
  const r = new Reader(b); const o = { roomId: r.bytes(32), adminPub: r.bytes(32), sig: r.bytes(64) }; r.end(); return o;
}
export { Reader };

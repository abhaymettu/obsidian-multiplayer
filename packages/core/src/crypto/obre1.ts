// OBRE-1 v1 constructions (SPEC 5.2 to 5.15). Byte layouts come from ../wire.
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { A, cat, ctEq, eq, isZero, u8, u16, u32, u64, zeros, b64u, unb64u, cmp, hex } from "../util/bytes.js";
import * as W from "../wire/index.js";
import { CryptoError, HKDF, HMAC, H64, H128, aeadOpen, aeadSeal, blake3, edPub, edSign, edVerify, sha256, xPub, xShared } from "./primitives.js";
import type { RandomPort } from "../ports.js";

// ---------- 5.2 key schedule ----------
export const roomIdFromRoot = (kRoot: Uint8Array): Uint8Array => HMAC(kRoot, A("obre1-room-id-v1"));
export const epoch0Key = (kRoot: Uint8Array, roomId: Uint8Array): Uint8Array => HKDF(kRoot, roomId, "obre1-epoch-0-v1");
export interface EpochKeys { epoch: number; kEpoch: Uint8Array; K_op: Uint8Array; K_commit: Uint8Array; K_ephem: Uint8Array; K_meta: Uint8Array; K_comment: Uint8Array }
export function epochKeys(kEpoch: Uint8Array, roomId: Uint8Array, e: number): EpochKeys {
  const s = cat(roomId, u32(e));
  return {
    epoch: e, kEpoch,
    K_op: HKDF(kEpoch, s, "obre1-op-aead-v1"), K_commit: HKDF(kEpoch, s, "obre1-ctx-commit-v1"), K_ephem: HKDF(kEpoch, s, "obre1-ephem-aead-v1"),
    K_meta: HKDF(kEpoch, s, "obre1-meta-aead-v1"), K_comment: HKDF(kEpoch, s, "obre1-comment-aead-v1"),
  };
}
export const nonceKey = (deviceNonceSecret: Uint8Array, roomId: Uint8Array): Uint8Array => HKDF(deviceNonceSecret, roomId, "obre1-nonce-key-v1");
export function linkKeys(linkSeed: Uint8Array): { signSeed: Uint8Array; kxPriv: Uint8Array; pub: Uint8Array; kxPub: Uint8Array } {
  const signSeed = HKDF(linkSeed, zeros(0), "obre1-link-sign-v1");
  const kxPriv = HKDF(linkSeed, zeros(0), "obre1-link-kx-v1");
  return { signSeed, kxPriv, pub: edPub(signSeed), kxPub: xPub(kxPriv) };
}

// ---------- 5.4 padding ----------
export const OP_BUCKET_MAX = 1048576;
export const OP_PLAIN_MAX = OP_BUCKET_MAX - 5;
export function opBucket(n: number): number {
  let b = 256;
  while (4 + n + 1 > b) b *= 2;
  if (b > OP_BUCKET_MAX) throw new CryptoError("ERR_OVERSIZE", "op plaintext over 1,048,571 B");
  return b;
}
export const ckptBucket = (n: number): number => Math.ceil((4 + n + 1) / 4096) * 4096;
export function pad(pt: Uint8Array, bucket: number): Uint8Array {
  if (4 + pt.length + 1 > bucket) throw new CryptoError("ERR_OVERSIZE", "bucket too small");
  const o = new Uint8Array(bucket);
  o.set(u32(pt.length)); o.set(pt, 4); o[4 + pt.length] = 0x80;
  return o;
}
export function unpad(b: Uint8Array): Uint8Array {
  if (b.length < 5) throw new CryptoError("ERR_COMMIT_MISMATCH", "pad short");
  const n = new DataView(b.buffer, b.byteOffset).getUint32(0);
  if (4 + n + 1 > b.length || b[4 + n] !== 0x80) throw new CryptoError("ERR_COMMIT_MISMATCH", "pad marker");
  for (let i = 5 + n; i < b.length; i++) if (b[i] !== 0) throw new CryptoError("ERR_COMMIT_MISMATCH", "pad tail");
  return b.slice(4, 4 + n);
}

// ---------- 5.5 hedged nonce ----------
export interface HedgeLog { ctr: number; rand32: Uint8Array; epoch: number; frameType: number; ptSha256: Uint8Array; nonce: Uint8Array }
export class Hedger {
  log: HedgeLog[] = [];
  keepLog = false;
  readonly kNonce: Uint8Array; readonly random: RandomPort; ctr: number; readonly onCtr?: (c: number) => void;
  constructor(kNonce: Uint8Array, random: RandomPort, ctr = 0, onCtr?: (c: number) => void) { this.kNonce = kNonce; this.random = random; this.ctr = ctr; this.onCtr = onCtr; }
  nonce(epoch: number, frameType: number, pt: Uint8Array, rand32?: Uint8Array): Uint8Array {
    const r = rand32 ?? new Uint8Array(32);
    if (!rand32) this.random.fill(r);
    const c = this.ctr++;
    this.onCtr?.(this.ctr);
    const ph = sha256(pt);
    const n = HMAC(this.kNonce, A("obre1-nonce-v1"), r, u64(c), u32(epoch), u8(frameType), ph).slice(0, 24);
    if (this.keepLog) this.log.push({ ctr: c, rand32: r, epoch, frameType, ptSha256: ph, nonce: n });
    return n;
  }
}
/** Start-up CSPRNG self check (5.5): two equal or all-zero draws mean ERR_CSPRNG_FAULT (warning). */
export function csprngFault(random: RandomPort): boolean {
  const a = new Uint8Array(32), b = new Uint8Array(32);
  random.fill(a); random.fill(b);
  return eq(a, b) || isZero(a) || isZero(b);
}

// ---------- 5.3 CapCerts ----------
export interface CertInput { roomId: Uint8Array; capId: Uint8Array; subjectPub: Uint8Array; subjectKxPub: Uint8Array; role: number; minEpoch: number; expiresAt: bigint; flags: number; issuerPub: Uint8Array }
export function signCert(issuerSeed: Uint8Array, c: CertInput): Uint8Array {
  const p = W.encodeCapPayload(c);
  return cat(p, edSign(issuerSeed, cat(A("obre1-cap-v1"), p)));
}
export interface ChainCtx { roomId: Uint8Array; adminPub: Uint8Array; revoked?: (capId: Uint8Array) => boolean; entryEpoch?: number; entryTsMs?: bigint; /** kill-suite null arms (UNIFIED-SPEC 6.2); production never sets it */ mutant?: { noSponsorCeiling?: boolean } }
/** E-A1: the sponsored leaf's cap_id, derived from the sponsor's cap_id and the agent's subject key (never chosen). */
export const sponsoredCapId = (sponsorCapId: Uint8Array, subjectPub: Uint8Array) => sha256(cat(A("obre1-sponsored-cap-v1"), sponsorCapId, subjectPub)).slice(0, 16);
export const isAgent = (c: { flags: number }) => (c.flags & 2) !== 0;
/** E-A3: is_agent caps never send CHECKPOINT_COMMIT, ATTEST or DISPUTE. */
export const mayCheckpoint = (leaf: { flags: number; role: number }) => !isAgent(leaf) && leaf.role >= 3;
/** E-A1: a cap_id keeps the first chain accepted for it; a different chain later is refused (ERR_UNAUTHORIZED_WRITER). */
export class ChainBook {
  private m = new Map<string, Uint8Array[]>();
  get(capId: Uint8Array): Uint8Array[] | undefined { return this.m.get(hex(capId)); }
  accept(capId: Uint8Array, chain: Uint8Array[]): boolean {
    const k = hex(capId), have = this.m.get(k);
    if (!have) { this.m.set(k, chain.map((c) => c.slice())); return true; }
    return have.length === chain.length && have.every((c, i) => eq(c, chain[i]));
  }
  delete(capId: Uint8Array) { this.m.delete(hex(capId)); }
}
// ---------- E-A5 bound peer ids (2.5.1) ----------
/** u32 big-endian of SHA-256("obmp-peer-v1" || cap_id)[0..4] */
const tagMemo = new Map<string, number>();
/** cap tag of a bound peer (2.5.1); memoised: PB checks every span of every remote entry */
export const tag32 = (capId: Uint8Array): number => {
  const k = String.fromCharCode(...capId); const t = tagMemo.get(k); if (t !== undefined) return t;
  const v = new DataView(sha256(cat(A("obmp-peer-v1"), capId)).buffer).getUint32(0);
  if (tagMemo.size >= 4096) tagMemo.clear();
  tagMemo.set(k, v); return v;
};
/** low 31 bits of the big-endian u64 of SHA-256(x)[0..8] */
export const H31 = (x: Uint8Array) => { const d = sha256(x); return new DataView(d.buffer, d.byteOffset).getBigUint64(0) & 0x7fffffffn; };
/** bit 63 = 0 || tag32(cap_id) || low31 */
export const boundPeer = (capId: Uint8Array, low31: number | bigint) => (BigInt(tag32(capId)) << 31n) | (BigInt(low31) & 0x7fffffffn);
export const agentReplicaPeer = (capId: Uint8Array, replicaId16: Uint8Array) => boundPeer(capId, H31(cat(A("obmp-agent-v1"), capId, replicaId16)));
export const peerBoundTo = (peer: bigint, capId: Uint8Array) => peer >> 63n === 0n && ((peer >> 31n) & 0xffffffffn) === BigInt(tag32(capId));
/** Chain validity (5.3, B1, B13). Bad signature: ERR_SIG_INVALID; bad structure, revoked, expired: ERR_UNAUTHORIZED_WRITER. */
/** P0-5: `next` renews `prev` for one claimed Edit link: the same chain except the leaf's expires_at (both nonzero)
 *  and signature, on a person's link leaf (role 3, is_link, not is_agent). Signatures are verifyChain's job. */
export function isRenewal(prev: Uint8Array[], next: Uint8Array[]): boolean {
  if (prev.length !== next.length || prev.length < 1) return false;
  for (let i = 1; i < prev.length; i++) if (!eq(prev[i], next[i])) return false;
  const a = prev[0], b = next[0];
  if (a.length !== W.CERT_LEN || b.length !== W.CERT_LEN) return false;
  for (let i = 0; i < W.CERT_PAYLOAD_LEN; i++) if ((i < 118 || i >= 126) && a[i] !== b[i]) return false;
  const ca = W.decodeCapCert(a), cb = W.decodeCapCert(b);
  return ca.role === 3 && ca.flags === 1 && ca.expiresAt !== 0n && cb.expiresAt !== 0n;
}

export function verifyChain(certBytes: Uint8Array[], ctx: ChainCtx): { leaf: W.CapCert; role: number; certs: W.CapCert[] } {
  if (certBytes.length < 1 || certBytes.length > 2) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "chain length");
  const certs = certBytes.map(W.decodeCapCert);
  for (const c of certs) {
    if (c.version !== 1 || c.role < 1 || c.role > 4) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "cert fields");
    if (!edVerify(c.issuerPub, cat(A("obre1-cap-v1"), c.payload), c.sig)) throw new CryptoError("ERR_SIG_INVALID", "cert signature");
  }
  for (const c of certs) {
    if (!eq(c.roomId, ctx.roomId)) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "room mismatch");
    if (ctx.revoked?.(c.capId)) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "revoked cap");
  }
  const leaf = certs[0];
  // E-A1 (UNIFIED-SPEC 2.1): reserved bits zero; is_agent needs is_link and role 1..3
  for (const c of certs) {
    if ((c.flags & 0xfc) !== 0) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "reserved cert flags");
    if ((c.flags & 2) !== 0 && ((c.flags & 1) === 0 || c.role === 4)) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "agent cert rules");
  }
  if (certs.length === 1) {
    if (!eq(leaf.issuerPub, ctx.adminPub)) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "issuer is not admin");
  } else {
    const mid = certs[1];
    if (mid.flags !== 0 || !eq(leaf.issuerPub, mid.subjectPub) || !eq(mid.issuerPub, ctx.adminPub)) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "delegation rules");
    if (mid.role === 4) {
      if (leaf.role >= 4) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "delegation rules");
    } else if (!ctx.mutant?.noSponsorCeiling) {
      // sponsored form (D18): a WRITE member issues agent leaves only, cap_id derived, inside its role and expiry
      if (mid.role !== 3 || leaf.flags !== 3 || leaf.role > mid.role || leaf.expiresAt === 0n || (mid.expiresAt !== 0n && leaf.expiresAt > mid.expiresAt) || leaf.minEpoch < mid.minEpoch
        || !eq(leaf.capId, sponsoredCapId(mid.capId, leaf.subjectPub)))
        throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "sponsored chain rules");
    }
  }
  if (ctx.entryEpoch !== undefined && leaf.minEpoch > ctx.entryEpoch) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "min_epoch");
  if (ctx.entryTsMs !== undefined) {
    for (const c of certs) if (c.expiresAt !== 0n && ctx.entryTsMs >= c.expiresAt * 1000n) throw new CryptoError("ERR_UNAUTHORIZED_WRITER", "expired");
  }
  return { leaf, role: leaf.role, certs };
}

// ---------- 5.6 auth ----------
export const authProofMsg = (roomId: Uint8Array, nonce: Uint8Array, curEpoch: number) => cat(A("obre1-auth-v1"), roomId, nonce, u32(curEpoch));
export const authProof = (seed: Uint8Array, roomId: Uint8Array, nonce: Uint8Array, curEpoch: number) => edSign(seed, authProofMsg(roomId, nonce, curEpoch));

// ---------- 5.7 ClientOp ----------
export interface BuiltOp { padded: Uint8Array; nonce: Uint8Array; aad: Uint8Array; ctTag: Uint8Array; tCommit: Uint8Array; sig: Uint8Array; body: Uint8Array; opHash: Uint8Array }
export interface OpInput { ftype: number; roomId: Uint8Array; keys: EpochKeys; authorSeed: Uint8Array; capId: Uint8Array; lastSeq: bigint; chain16: Uint8Array; parents: Uint8Array[]; opId: Uint8Array; plain: Uint8Array; hedger: Hedger; rand32?: Uint8Array }
export const opPlain = (docId: Uint8Array, kind: number, update: Uint8Array) => cat(docId, u8(kind), update);
export function checkParents(parents: Uint8Array[]): boolean {
  if (parents.length > 8) return false;
  for (let i = 1; i < parents.length; i++) if (cmp(parents[i - 1], parents[i]) >= 0) return false;
  return true;
}
export function buildOp(o: OpInput): BuiltOp {
  if (!checkParents(o.parents)) throw new CryptoError("ERR_BAD_PARENTS", "parents must be strictly ascending, at most 8");
  const padded = pad(o.plain, opBucket(o.plain.length));
  const nonce = o.hedger.nonce(o.keys.epoch, o.ftype, padded, o.rand32);
  const aad = W.encodeOpAad(o.ftype, o.roomId, o.keys.epoch, o.opId, o.capId, o.lastSeq, o.chain16, o.parents);
  const key = o.ftype === W.FT.OP_COMMENT ? o.keys.K_comment : o.keys.K_op;
  const ctTag = aeadSeal(key, nonce, aad, padded);
  const tCommit = commitTag(o.keys.K_commit, nonce, aad, ctTag.slice(ctTag.length - 16));
  const sig = edSign(o.authorSeed, cat(A("obre1-op-v1"), aad, sha256(cat(ctTag, tCommit))));
  const body = W.encodeClientOp({ opId: o.opId, capId: o.capId, lastSeq: o.lastSeq, chain16: o.chain16, parents: o.parents, nonce, ctTag, tCommit, sig });
  return { padded, nonce, aad, ctTag, tCommit, sig, body, opHash: sha256(body) };
}
export const commitTag = (kCommit: Uint8Array, nonce: Uint8Array, aad: Uint8Array, tag16: Uint8Array) =>
  HMAC(kCommit, A("obre1-ctx-v1"), nonce, u32(aad.length), aad, tag16);
export const opSigMsg = (aad: Uint8Array, ctTag: Uint8Array, tCommit: Uint8Array) => cat(A("obre1-op-v1"), aad, sha256(cat(ctTag, tCommit)));
/** Verify signature only (relay side and client step 2). */
export function verifyOpSig(body: Uint8Array, ftype: number, roomId: Uint8Array, epoch: number, authorPub: Uint8Array): W.ClientOpBody {
  const op = W.decodeClientOp(body);
  const aad = W.encodeOpAad(ftype, roomId, epoch, op.opId, op.capId, op.lastSeq, op.chain16, op.parents);
  if (!edVerify(authorPub, opSigMsg(aad, op.ctTag, op.tCommit), op.sig)) throw new CryptoError("ERR_SIG_INVALID", "op signature");
  return op;
}
/** Client order (5.7): sig, t_commit (constant time) before AEAD, AEAD, unpad. Returns `plain`. */
export function openOp(body: Uint8Array, ftype: number, roomId: Uint8Array, keys: EpochKeys, authorPub: Uint8Array): { op: W.ClientOpBody; plain: Uint8Array; docId: Uint8Array; kind: number; update: Uint8Array } {
  return openOpSigned(verifyOpSig(body, ftype, roomId, keys.epoch, authorPub), ftype, roomId, keys);
}
/** The steps after a passed `verifyOpSig` (t_commit, AEAD, unpad), so a caller that checked the sig first does not
 *  verify it twice. */
export function openOpSigned(op: W.ClientOpBody, ftype: number, roomId: Uint8Array, keys: EpochKeys): { op: W.ClientOpBody; plain: Uint8Array; docId: Uint8Array; kind: number; update: Uint8Array } {
  const aad = W.encodeOpAad(ftype, roomId, keys.epoch, op.opId, op.capId, op.lastSeq, op.chain16, op.parents);
  const t = commitTag(keys.K_commit, op.nonce, aad, op.ctTag.slice(op.ctTag.length - 16));
  if (!ctEq(t, op.tCommit)) throw new CryptoError("ERR_COMMIT_MISMATCH", "t_commit");
  const padded = aeadOpen(ftype === W.FT.OP_COMMENT ? keys.K_comment : keys.K_op, op.nonce, aad, op.ctTag);
  const plain = unpad(padded);
  if (plain.length < 17) throw new CryptoError("ERR_COMMIT_MISMATCH", "plain short");
  return { op, plain, docId: plain.slice(0, 16), kind: plain[16], update: plain.slice(17) };
}

// ---------- 5.8 chain and fingerprint ----------
export const chainHash = (prev: Uint8Array, seq: bigint | number, epoch: number, etype: number, entry: Uint8Array) =>
  chainHashOf(prev, seq, epoch, etype, sha256(entry));
/** chainHash with sha256(entry) already known (an own op's opHash from buildOp). */
export const chainHashOf = (prev: Uint8Array, seq: bigint | number, epoch: number, etype: number, entrySha256: Uint8Array) =>
  sha256(cat(A("obre1-chain-v1"), prev, u64(seq), u32(epoch), u8(etype), entrySha256));
export function safetyFingerprint(adminPub: Uint8Array, seq: bigint, chainHash: Uint8Array): string {
  const h = sha256(cat(A("obre1-fpr-v1"), adminPub, u64(seq), chainHash));
  let bits = 0n;
  for (let i = 0; i < 9; i++) bits = (bits << 8n) | BigInt(h[i]);
  bits >>= 72n - 66n;
  const words: string[] = [];
  for (let i = 0; i < 6; i++) words.push(wordlist[Number((bits >> BigInt(55 - 11 * i)) & 2047n)]);
  return words.join(" ");
}

// ---------- 5.9 EPHEMERAL ----------
export const ephAad = (roomId: Uint8Array, epoch: number, capId: Uint8Array) => cat(u8(1), u8(0x20), roomId, u32(epoch), capId);
export function sealEphemeral(keys: EpochKeys, roomId: Uint8Array, capId: Uint8Array, plain: Uint8Array, hedger: Hedger, rand32?: Uint8Array): Uint8Array {
  if (plain.length > 114) throw new CryptoError("ERR_OVERSIZE", "presence plaintext over 114 B");
  const padded = pad(plain, 128);
  const nonce = hedger.nonce(keys.epoch, 0x20, padded, rand32);
  return W.encodeEphemeral({ capId, nonce, ct: aeadSeal(keys.K_ephem, nonce, ephAad(roomId, keys.epoch, capId), padded) });
}
export function openEphemeral(keys: EpochKeys, roomId: Uint8Array, body: Uint8Array): { capId: Uint8Array; plain: Uint8Array } {
  const e = W.decodeEphemeral(body);
  return { capId: e.capId, plain: unpad(aeadOpen(keys.K_ephem, e.nonce, ephAad(roomId, keys.epoch, e.capId), e.ct)) };
}
export const presenceIndex = (capId: Uint8Array): number => sha256(capId)[0] % 8;

// ---------- 5.10 EPOCH_ROTATE ----------
export interface WrapInput { capId: Uint8Array; kxPub: Uint8Array; ephPriv?: Uint8Array; nonce?: Uint8Array }
export function makeWrap(roomId: Uint8Array, newEpoch: number, kNew: Uint8Array, w: WrapInput, random: RandomPort, hedger?: Hedger): W.WrapEntry & { wk: Uint8Array } {
  const ephPriv = w.ephPriv ?? fillNew(random, 32);
  const ephPub = xPub(ephPriv);
  const ss = xShared(ephPriv, w.kxPub);
  const wk = HKDF(ss, cat(roomId, u32(newEpoch)), cat(A("obre1-wrap-v1"), ephPub, w.kxPub, w.capId));
  // hedged (5.5): frame 0x50, pt = the unpadded wrap plaintext (K_epoch[new]); a fixed nonce only from the vectors
  const nonce = w.nonce ?? (hedger ? hedger.nonce(newEpoch, 0x50, kNew) : fillNew(random, 24));
  const ct = aeadSeal(wk, nonce, cat(A("obre1-wrap-aad-v1"), roomId, u32(newEpoch), w.capId), kNew);
  return { capId: w.capId, ephPub, nonce, ct, wk };
}
export function openWrap(roomId: Uint8Array, newEpoch: number, w: W.WrapEntry, kxPriv: Uint8Array): Uint8Array {
  const kxPub = xPub(kxPriv);
  const ss = xShared(kxPriv, w.ephPub);
  const wk = HKDF(ss, cat(roomId, u32(newEpoch)), cat(A("obre1-wrap-v1"), w.ephPub, kxPub, w.capId));
  return aeadOpen(wk, w.nonce, cat(A("obre1-wrap-aad-v1"), roomId, u32(newEpoch), w.capId), w.ct);
}
const prevKeyAad = (roomId: Uint8Array, e: number) => cat(A("obre1-prevkey-v1"), roomId, u32(e));
export function sealPrevKey(roomId: Uint8Array, newEpoch: number, kMetaNew: Uint8Array, kPrev: Uint8Array, nonce: Uint8Array) {
  return { nonce, ct: aeadSeal(kMetaNew, nonce, prevKeyAad(roomId, newEpoch), kPrev) };
}
export const openPrevKey = (roomId: Uint8Array, newEpoch: number, kMetaNew: Uint8Array, box: { nonce: Uint8Array; ct: Uint8Array }) =>
  aeadOpen(kMetaNew, box.nonce, prevKeyAad(roomId, newEpoch), box.ct);
export interface RotateInput {
  roomId: Uint8Array; newEpoch: number; prevRecordHash: Uint8Array; revoked: Uint8Array[]; recipients: WrapInput[];
  kNew: Uint8Array; kPrev: Uint8Array; issuerSeed: Uint8Array; ext?: Uint8Array; prevKeyNonce?: Uint8Array; random: RandomPort;
  /** hedges every wrap and prev_key_box nonce (5.5); absent only where the vectors pin fixed nonces */
  hedger?: Hedger;
}
export function buildEpochRecord(r: RotateInput): Uint8Array {
  const revoked = [...r.revoked].sort(cmp);
  const wraps = r.recipients.map((w) => makeWrap(r.roomId, r.newEpoch, r.kNew, w, r.random, r.hedger)).sort((a, b) => cmp(a.capId, b.capId));
  const kMeta = epochKeys(r.kNew, r.roomId, r.newEpoch).K_meta;
  const unsigned = W.encodeEpochUnsigned({
    roomId: r.roomId, newEpoch: r.newEpoch, prevRecordHash: r.prevRecordHash, revoked, wraps,
    prevKeyBox: sealPrevKey(r.roomId, r.newEpoch, kMeta, r.kPrev, r.prevKeyNonce ?? (r.hedger ? r.hedger.nonce(r.newEpoch, 0x50, r.kPrev) : fillNew(r.random, 24))),
    epochKeySource: 1, ext: r.ext ?? zeros(0), issuerPub: edPub(r.issuerSeed),
  });
  return cat(unsigned, edSign(r.issuerSeed, cat(A("obre1-epoch-v1"), unsigned)));
}
export function verifyEpochRecord(bytes: Uint8Array): W.EpochRecord {
  const rec = W.decodeEpochRecord(bytes);
  if (!edVerify(rec.issuerPub, cat(A("obre1-epoch-v1"), rec.unsigned), rec.sig)) throw new CryptoError("ERR_SIG_INVALID", "epoch record signature");
  return rec;
}
export const trimTlv = (rootFrontiers: Uint8Array) => cat(u8(1), u16(rootFrontiers.length), rootFrontiers);

// ---------- 5.11 checkpoints ----------
export function stateFingerprint(confirmed: Array<[Uint8Array, Array<[bigint, number]>]>): Uint8Array {
  const s = [...confirmed].sort((a, b) => cmp(a[0], b[0]));
  return sha256(cat(A("obre1-state-v1"), u32(s.length), ...s.map(([d, vv]) => cat(d, W.encodeCanonVV(vv)))));
}
export const keyedStateDigest = (kCommit: Uint8Array, fingerprint: Uint8Array) => HMAC(kCommit, A("obre1-digest-v1"), fingerprint);
export function encodeBundle(docs: Array<[Uint8Array, Uint8Array]>): Uint8Array {
  const s = [...docs].sort((a, b) => cmp(a[0], b[0]));
  return cat(u32(s.length), ...s.map(([d, snap]) => cat(d, u32(snap.length), snap)));
}
export function decodeBundle(b: Uint8Array): Array<[Uint8Array, Uint8Array]> {
  const r = new W.Reader(b); const n = r.u32(); const out: Array<[Uint8Array, Uint8Array]> = [];
  for (let i = 0; i < n; i++) { const d = r.bytes(16); const l = r.u32(); out.push([d, r.bytes(l)]); }
  r.end(); return out;
}
const ckptAad = (roomId: Uint8Array, epoch: number, ckptId: Uint8Array) => cat(A("obre1-ckpt-blob-v1"), roomId, u32(epoch), ckptId);
/** `nonce` is fixed (vectors) or a function of the padded bundle, the exact AEAD input the hedge binds (5.5) */
export function sealCheckpointBlob(keys: EpochKeys, roomId: Uint8Array, ckptId: Uint8Array, bundle: Uint8Array, nonceOrHedge: Uint8Array | ((padded: Uint8Array) => Uint8Array)): Uint8Array {
  const padded = pad(bundle, ckptBucket(bundle.length));
  const nonce = typeof nonceOrHedge === "function" ? nonceOrHedge(padded) : nonceOrHedge;
  const aad = ckptAad(roomId, keys.epoch, ckptId);
  const ct = aeadSeal(keys.K_op, nonce, aad, padded);
  return cat(nonce, ct, commitTag(keys.K_commit, nonce, aad, ct.slice(ct.length - 16)));
}
export function openCheckpointBlob(keys: EpochKeys, roomId: Uint8Array, ckptId: Uint8Array, blob: Uint8Array): Uint8Array {
  if (blob.length < 24 + 16 + 32) throw new CryptoError("ERR_COMMIT_MISMATCH", "blob short");
  const nonce = blob.slice(0, 24), ct = blob.slice(24, blob.length - 32), t = blob.slice(blob.length - 32);
  const aad = ckptAad(roomId, keys.epoch, ckptId);
  if (!ctEq(commitTag(keys.K_commit, nonce, aad, ct.slice(ct.length - 16)), t)) throw new CryptoError("ERR_COMMIT_MISMATCH", "checkpoint t_commit");
  return unpad(aeadOpen(keys.K_op, nonce, aad, ct));
}
export const signCkptHeader = (seed: Uint8Array, header: Uint8Array) => edSign(seed, cat(A("obre1-ckpt-v1"), header));
export const verifyCkptHeader = (pub: Uint8Array, header: Uint8Array, sig: Uint8Array) => edVerify(pub, cat(A("obre1-ckpt-v1"), header), sig);
const attMsg = (label: string, roomId: Uint8Array, ckptId: Uint8Array, digest: Uint8Array, capId: Uint8Array) => cat(A(label), roomId, ckptId, digest, capId);
export const signAttest = (seed: Uint8Array, dispute: boolean, roomId: Uint8Array, ckptId: Uint8Array, digest: Uint8Array, capId: Uint8Array) =>
  edSign(seed, attMsg(dispute ? "obre1-dispute-v1" : "obre1-attest-v1", roomId, ckptId, digest, capId));
export const verifyAttest = (pub: Uint8Array, dispute: boolean, roomId: Uint8Array, a: W.AttestBody) =>
  edVerify(pub, attMsg(dispute ? "obre1-dispute-v1" : "obre1-attest-v1", roomId, a.checkpointId, a.digest, a.capId), a.sig);

// ---------- 5.12 attachments (AES-256-GCM via WebCrypto) ----------
export const CHUNK = 1048576;
const subtle = (): SubtleCrypto => crypto.subtle;
/** Padme padded length (the Padding Suffices scheme, jedisct1 reference): e = bitlen(L) - 1, s = bitlen(e),
 *  round up to a multiple of 2^(e - s). Overhead stays under 12 percent, leakage is O(log log M) bits. */
export const padmeLen = (len: number): number => {
  if (len <= 0) return 0;
  const e = 31 - Math.clz32(len);
  const sb = e === 0 ? 0 : 32 - Math.clz32(e);
  const mask = (1 << (e - sb)) - 1;
  return (len + mask) & ~mask;
};
const chunkNonce = (i: number) => cat(zeros(4), u64(i));
const chunkAad = (roomId: Uint8Array, blobId: Uint8Array, i: number, fin: boolean) => cat(A("obre1-blob-v1"), roomId, blobId, u64(i), u8(fin ? 1 : 0));
export async function encryptBlob(cek: Uint8Array, roomId: Uint8Array, blobId: Uint8Array, pt: Uint8Array): Promise<{ object: Uint8Array; rootHash: Uint8Array; chunkCount: number }> {
  const key = await subtle().importKey("raw", cek as BufferSource, "AES-GCM", false, ["encrypt"]);
  const n = Math.ceil(Math.max(pt.length, 1) / CHUNK);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const fin = i === n - 1;
    let chunk = pt.slice(i * CHUNK, Math.min(pt.length, (i + 1) * CHUNK));
    if (fin) { const r = chunk.length; const o = new Uint8Array(padmeLen(r + 1)); o.set(chunk); o[r] = 0x80; chunk = o; }
    const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: chunkNonce(i) as BufferSource, additionalData: chunkAad(roomId, blobId, i, fin) as BufferSource }, key, chunk));
    parts.push(ct);
  }
  const object = cat(...parts);
  return { object, rootHash: sha256(object), chunkCount: n };
}
/** Download verification (5.12): length, every tag, root hash, then keyed BLAKE3 against the manifest. */
export async function decryptBlob(cek: Uint8Array, roomId: Uint8Array, blobId: Uint8Array, object: Uint8Array, m: { size: number; rootHash: Uint8Array; dedupKey?: Uint8Array; kDedup?: Uint8Array }): Promise<Uint8Array> {
  if (!eq(sha256(object), m.rootHash)) throw new CryptoError("ERR_COMMIT_MISMATCH", "root hash");
  const key = await subtle().importKey("raw", cek as BufferSource, "AES-GCM", false, ["decrypt"]);
  const n = Math.ceil(Math.max(m.size, 1) / CHUNK);
  const lastPt = m.size - (n - 1) * CHUNK;
  const expected = (n - 1) * (CHUNK + 16) + padmeLen(lastPt + 1) + 16;
  if (object.length !== expected) throw new CryptoError("ERR_COMMIT_MISMATCH", "object length");
  const parts: Uint8Array[] = [];
  let off = 0;
  for (let i = 0; i < n; i++) {
    const fin = i === n - 1;
    const len = fin ? object.length - off : CHUNK + 16;
    let pt: Uint8Array;
    try {
      pt = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: chunkNonce(i) as BufferSource, additionalData: chunkAad(roomId, blobId, i, fin) as BufferSource }, key, object.slice(off, off + len)));
    } catch { throw new CryptoError("ERR_COMMIT_MISMATCH", "chunk tag"); }
    off += len;
    if (fin) {
      let e = pt.length - 1;
      while (e >= 0 && pt[e] === 0) e--;
      if (e < 0 || pt[e] !== 0x80) throw new CryptoError("ERR_COMMIT_MISMATCH", "chunk pad");
      pt = pt.slice(0, e);
    }
    parts.push(pt);
  }
  const out = cat(...parts);
  if (out.length !== m.size) throw new CryptoError("ERR_COMMIT_MISMATCH", "plaintext length");
  if (m.dedupKey && m.kDedup && !eq(blake3(out, m.kDedup), m.dedupKey)) throw new CryptoError("ERR_COMMIT_MISMATCH", "dedup hash");
  return out;
}
export const dedupKey = (kDedup: Uint8Array, pt: Uint8Array) => blake3(pt, kDedup);

// ---------- 5.13 fragment, 5.3 invite ----------
/** The builder holds no hidden fallback: every link is built on the origin its caller names. */
export { SHARE_ORIGIN } from "../origin.js";
export function makeLinkUrl(origin: string, roomId: Uint8Array, f: W.FragmentBody): string {
  return `${origin}/r/${b64u(roomId)}#v1.${b64u(W.encodeFragmentBody(f))}`;
}
export function parseInvite(inv: string): { kind: "link" | "member"; body: W.FragmentBody } {
  const hashAt = inv.indexOf("#");
  const s = hashAt >= 0 ? inv.slice(hashAt + 1) : inv;
  if (s.startsWith("p1.")) throw new CryptoError("ERR_NEWER_APP", "This link needs a newer app");
  if (s.startsWith("v1.")) return { kind: "link", body: W.decodeFragmentBody(unb64u(s.slice(3)), true) };
  if (s.startsWith("i1.")) return { kind: "member", body: W.decodeFragmentBody(unb64u(s.slice(3)), false) };
  throw new CryptoError("ERR_BAD_INVITE", "unknown invite format");
}
export const makeInvite = (f: Omit<W.FragmentBody, "linkSeed">) => "i1." + b64u(W.encodeFragmentBody({ ...f, linkSeed: undefined }));

// ---------- B5 single-use edit-link admission ----------
// The fragment of an edit link carries a random 32-byte admission secret in the kEpoch slot and zeros in the
// linkSeed slot. The real kEpoch and the link seed (the cap's signing and wrap key, which every later
// EPOCH_ROTATE wraps to) live in a relay-held box: plaintext `u32 epoch || kEpoch || linkSeed`, sealed under HKDF(secret), stored under a lookup
// key that is a different HKDF of the same secret. The relay burns the box on first claim and never sees either
// plaintext; a second claimant finds nothing and the join fails ERR_LINK_SPENT.
export const linkLookupKey = (secret: Uint8Array) => HKDF(secret, A("obre1-link-lookup-v1"), "obmp").slice(0, 16);
export function sealLinkBox(secret: Uint8Array, epoch: number, kEpoch: Uint8Array, linkSeed: Uint8Array, random: RandomPort): Uint8Array {
  const key = HKDF(secret, A("obre1-link-wrap-v1"), "obmp");
  const nonce = new Uint8Array(24); random.fill(nonce);
  const ct = aeadSeal(key, nonce, A("obre1-link-box-v1"), cat(u32(epoch), kEpoch, linkSeed));
  return cat(nonce, ct);
}
/** box = nonce 24 || AEAD(u32 epoch || kEpoch 32 || linkSeed 32) + tag 16 */
export const LINK_BOX_LEN = 24 + 4 + 32 + 32 + 16;
export function openLinkBox(secret: Uint8Array, box: Uint8Array): { epoch: number; kEpoch: Uint8Array; linkSeed: Uint8Array } {
  if (box.length !== LINK_BOX_LEN) throw new CryptoError("ERR_LINK_SPENT", "box length");
  const key = HKDF(secret, A("obre1-link-wrap-v1"), "obmp");
  let pt: Uint8Array;
  try { pt = aeadOpen(key, box.slice(0, 24), A("obre1-link-box-v1"), box.slice(24)); }
  catch { throw new CryptoError("ERR_LINK_SPENT", "box does not open under this secret"); }
  return { epoch: new DataView(pt.buffer, pt.byteOffset).getUint32(0), kEpoch: pt.slice(4, 36), linkSeed: pt.slice(36, 68) };
}

// ---------- 5.14 peer ids and stamps ----------
export type FrontierIds = Array<[bigint, number]>;
export const canonFr = (f: FrontierIds) => W.encodeCanonVV(f);
/** ingest peer from the full 32-byte BLAKE3 of the disk bytes (the commit message carries it: PB re-hash, 2.5.1) */
export const ingestPeerB3 = (docId: Uint8Array, base: FrontierIds, b3: Uint8Array, algo = 1) =>
  H64(cat(A("obmp-ingest-v1"), docId, canonFr(base), b3, u16(algo)));
export const ingestPeer = (docId: Uint8Array, base: FrontierIds, disk: Uint8Array, algo = 1) => ingestPeerB3(docId, base, blake3(disk), algo);
export const repairPeer = (docId: Uint8Array, b1: FrontierIds, fs: FrontierIds) => H64(cat(A("obmp-repair-v1"), docId, canonFr(b1), canonFr(fs)));
export const redeletePeer = (docId: Uint8Array, repairP: bigint, repairStart: number, deleteP: bigint, deleteStart: number) =>
  H64(cat(A("obmp-redelete-v1"), docId, u64(repairP), u32(repairStart), u64(deleteP), u32(deleteStart)));
export const fileTag = (kDedup: Uint8Array, docId: Uint8Array) => HMAC(kDedup, A("obre1-file-tag-v1"), docId).slice(0, 16);
const stampAad = (roomId: Uint8Array, epoch: number, deviceTag: Uint8Array, fTag: Uint8Array, slot: number) =>
  cat(A("obre1-stamp-v1"), roomId, u32(epoch), deviceTag, fTag, u8(slot));
export interface StampPlain { docId: Uint8Array; h128: Uint8Array; frontiers: FrontierIds }
export function sealStamp(keys: EpochKeys, roomId: Uint8Array, deviceTag: Uint8Array, fTag: Uint8Array, slot: number, p: StampPlain, hedger: Hedger, rand32?: Uint8Array): Uint8Array {
  const plain = cat(p.docId, p.h128, canonFr(p.frontiers));
  const nonce = hedger.nonce(keys.epoch, 0x40, plain, rand32);
  const ctTag = aeadSeal(keys.K_meta, nonce, stampAad(roomId, keys.epoch, deviceTag, fTag, slot), plain);
  return W.encodeStampRecord({ deviceTag, fileTag: fTag, slot, nonce, ctTag });
}
export function openStamp(keys: EpochKeys, roomId: Uint8Array, rec: Uint8Array): StampPlain & { deviceTag: Uint8Array; fileTag: Uint8Array; slot: number } {
  const s = W.decodeStampRecord(rec);
  const plain = aeadOpen(keys.K_meta, s.nonce, stampAad(roomId, keys.epoch, s.deviceTag, s.fileTag, s.slot), s.ctTag);
  return { deviceTag: s.deviceTag, fileTag: s.fileTag, slot: s.slot, docId: plain.slice(0, 16), h128: plain.slice(16, 32), frontiers: W.decodeCanonVV(plain.slice(32)) };
}
export { H128 };

// ---------- 5.15 HTTP signature, room create ----------
export const httpSigMsg = (method: string, path: string, ts: bigint, contentSha: Uint8Array) => cat(A("obre1-http-v1"), A(method), u8(0), A(path), u8(0), u64(ts), contentSha);
export function signHttp(seed: Uint8Array, capId: Uint8Array, certs: Uint8Array[], method: string, path: string, body: Uint8Array, ts: bigint): Record<string, string> {
  const cs = sha256(body);
  const sig = edSign(seed, httpSigMsg(method, path, ts, cs));
  return { "X-OBRE1-Chain": b64u(W.encodeChain(certs)), "X-OBRE1-Content-SHA256": b64u(cs), Authorization: `OBRE1 ${b64u(capId)}.${ts.toString()}.${b64u(sig)}` };
}
export function parseHttpAuth(h: string): { capId: Uint8Array; ts: bigint; sig: Uint8Array } {
  const m = /^OBRE1 ([A-Za-z0-9_-]+)\.(0|[1-9][0-9]*)\.([A-Za-z0-9_-]+)$/.exec(h);
  if (!m) throw new CryptoError("ERR_SIG_INVALID", "authorization header");
  return { capId: unb64u(m[1]), ts: BigInt(m[2]), sig: unb64u(m[3]) };
}
export const roomCreateBody = (adminSeed: Uint8Array, roomId: Uint8Array) => {
  const pub = edPub(adminSeed);
  return W.encodeRoomCreate(roomId, pub, edSign(adminSeed, cat(A("obre1-room-create-v1"), roomId, pub)));
};
export const verifyRoomCreate = (b: Uint8Array) => { const r = W.decodeRoomCreate(b); return edVerify(r.adminPub, cat(A("obre1-room-create-v1"), r.roomId, r.adminPub), r.sig) ? r : null; };

function fillNew(random: RandomPort, n: number): Uint8Array { const b = new Uint8Array(n); random.fill(b); return b; }

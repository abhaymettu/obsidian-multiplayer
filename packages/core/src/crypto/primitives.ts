// OBRE-1 primitives (SPEC 5.0): SHA-256, HMAC-SHA256, HKDF-SHA256, BLAKE3, XChaCha20-Poly1305, strict Ed25519, X25519.
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 as nsha256, sha512 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { blake3 as nblake3 } from "@noble/hashes/blake3.js";
import { hchacha, xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { A, cat, isZero } from "../util/bytes.js";

/**
 * Native SHA-256, HMAC-SHA256 and ChaCha20-Poly1305 where the host has Node's crypto (Node, Electron with Node
 * integration): every op seals and hashes, and OpenSSL is 2x to 3x faster than the JS path. Each native path is
 * checked against noble at module load on fixed inputs and is used only when the bytes match; browsers and plain
 * Workers use noble.
 */
type NodeHash = { update(b: Uint8Array): NodeHash; digest(): Uint8Array };
type NodeAead = { setAAD(b: Uint8Array, o: { plaintextLength: number }): void; update(b: Uint8Array): Uint8Array; final(): Uint8Array; getAuthTag(): Uint8Array; setAuthTag(t: Uint8Array): void };
/** Node's process (absent in a browser or a Worker); only its getBuiltinModule is used here */
declare const process: { getBuiltinModule?: (n: string) => unknown } | undefined;
const proc = typeof process === "undefined" ? undefined : process;
type NodeSym = { createHash(a: string): NodeHash; createHmac(a: string, k: Uint8Array): NodeHash; createCipheriv(a: string, k: Uint8Array, iv: Uint8Array, o: { authTagLength: number }): NodeAead; createDecipheriv(a: string, k: Uint8Array, iv: Uint8Array, o: { authTagLength: number }): NodeAead };
const nodeSym: NodeSym | null = (() => {
  try { return (proc?.getBuiltinModule?.("node:crypto") as NodeSym | undefined) ?? null; } catch { return null; }
})();
const own = (b: Uint8Array): Uint8Array => new Uint8Array(b);   // fresh, exactly-sized buffer (Node may hand back a pooled view)
const nSha = (b: Uint8Array): Uint8Array => own(nodeSym!.createHash("sha256").update(b).digest());
function nHmac(k: Uint8Array, m: Uint8Array[]): Uint8Array { const h = nodeSym!.createHmac("sha256", k); for (const x of m) h.update(x); return own(h.digest()); }
const jHmac = (k: Uint8Array, m: Uint8Array[]): Uint8Array => hmac(nsha256, k, m.length === 1 ? m[0] : cat(...m));
/** HKDF-SHA256 (RFC 5869) with a 32-byte output: one extract, one expand block. */
const nHkdf = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Uint8Array =>
  nHmac(nHmac(salt.length ? salt : new Uint8Array(32), [ikm]), [info, Uint8Array.of(1)]);
let nativeSym = false;

export const sha256 = (b: Uint8Array): Uint8Array => (nativeSym ? nSha(b) : nsha256(b));
export const HMAC = (k: Uint8Array, ...m: Uint8Array[]): Uint8Array => (nativeSym ? nHmac(k, m) : jHmac(k, m));
export function HKDF(ikm: Uint8Array, salt: Uint8Array, info: string | Uint8Array): Uint8Array {
  const i = typeof info === "string" ? A(info) : info;
  return nativeSym ? nHkdf(ikm, salt, i) : hkdf(nsha256, ikm, salt, i, 32);
}
export const blake3 = (b: Uint8Array, key?: Uint8Array): Uint8Array => (key ? nblake3(b, { key }) : nblake3(b));
export const H128 = (b: Uint8Array): Uint8Array => nblake3(b).slice(0, 16);
/** H64 (5.14): u64 big-endian from BLAKE3-256(x)[0..8], top bit cleared. */
export function H64(b: Uint8Array): bigint {
  const d = nblake3(b);
  d[0] &= 0x7f;
  return new DataView(d.buffer, d.byteOffset).getBigUint64(0);
}

export class CryptoError extends Error {
  readonly alert: string;
  constructor(alert: string, msg: string) { super(`${alert}: ${msg}`); this.alert = alert; }
}

/** HChaCha20 (draft-irtf-cfrg-xchacha 2.2) through noble's permutation core: key and nonce[0..16] as little-endian words. */
const SIGMA = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
function hchacha20(k: Uint8Array, n16: Uint8Array): Uint8Array {
  const w = new Uint32Array(20);   // key 0..8, nonce 8..12, out 12..20
  const b = new Uint8Array(w.buffer); b.set(k, 0); b.set(n16, 32);
  hchacha(SIGMA, w.subarray(0, 8), w.subarray(8, 12), w.subarray(12, 20));
  const out = b.slice(48, 80); w.fill(0);
  return out;
}
/** XChaCha20-Poly1305 = ChaCha20-Poly1305 (RFC 8439) under the HChaCha20 subkey, nonce 0^4 || nonce[16..24]; ct || tag. */
function xParams(k: Uint8Array, nonce: Uint8Array): [Uint8Array, Uint8Array] {
  if (k.length !== 32 || nonce.length !== 24) throw new Error("xchacha20poly1305: key 32, nonce 24");
  const iv = new Uint8Array(12); iv.set(nonce.subarray(16, 24), 4);
  return [hchacha20(k, nonce.subarray(0, 16)), iv];
}
function nSeal(k: Uint8Array, nonce: Uint8Array, aad: Uint8Array, pt: Uint8Array): Uint8Array {
  const [sk, iv] = xParams(k, nonce);
  const c = nodeSym!.createCipheriv("chacha20-poly1305", sk, iv, { authTagLength: 16 }); sk.fill(0);
  c.setAAD(aad, { plaintextLength: pt.length });
  const a = c.update(pt), b = c.final(), t = c.getAuthTag();
  const out = new Uint8Array(a.length + b.length + 16); out.set(a, 0); out.set(b, a.length); out.set(t, a.length + b.length);
  return out;
}
function nOpen(k: Uint8Array, nonce: Uint8Array, aad: Uint8Array, ct: Uint8Array): Uint8Array {
  if (ct.length < 16) throw new Error("short");
  const [sk, iv] = xParams(k, nonce);
  const d = nodeSym!.createDecipheriv("chacha20-poly1305", sk, iv, { authTagLength: 16 }); sk.fill(0);
  const body = ct.subarray(0, ct.length - 16);
  d.setAAD(aad, { plaintextLength: body.length }); d.setAuthTag(ct.subarray(ct.length - 16));
  const a = d.update(body), b = d.final();   // final throws on a bad tag before any plaintext is returned
  const out = new Uint8Array(a.length + b.length); out.set(a, 0); out.set(b, a.length);
  return out;
}
export const aeadSeal = (k: Uint8Array, nonce: Uint8Array, aad: Uint8Array, pt: Uint8Array): Uint8Array =>
  (nativeSym ? nSeal(k, nonce, aad, pt) : xchacha20poly1305(k, nonce, aad).encrypt(pt));
export function aeadOpen(k: Uint8Array, nonce: Uint8Array, aad: Uint8Array, ct: Uint8Array): Uint8Array {
  try { return nativeSym ? nOpen(k, nonce, aad, ct) : xchacha20poly1305(k, nonce, aad).decrypt(ct); }
  catch { throw new CryptoError("ERR_COMMIT_MISMATCH", "AEAD open failed"); }
}
const eqB = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
/** Native SHA-256, HMAC, HKDF and XChaCha20-Poly1305 must match noble byte for byte, tamper included, or noble stays on. */
function nativeSymSelfTest(): boolean {
  if (!nodeSym) return false;
  try {
    const k = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255), n = Uint8Array.from({ length: 24 }, (_, i) => (i * 13 + 1) & 255);
    const aad = A("obre-selftest"), pt = Uint8Array.from({ length: 300 }, (_, i) => (i * 31) & 255), empty = new Uint8Array(0);
    if (!eqB(nSha(pt), nsha256(pt)) || !eqB(nHmac(k, [aad, pt]), jHmac(k, [aad, pt]))) return false;
    if (!eqB(nHkdf(pt, k, aad), hkdf(nsha256, pt, k, aad, 32)) || !eqB(nHkdf(pt, empty, aad), hkdf(nsha256, pt, empty, aad, 32))) return false;
    for (const m of [pt, empty]) {
      const ref = xchacha20poly1305(k, n, aad).encrypt(m);
      if (!eqB(nSeal(k, n, aad, m), ref) || !eqB(nOpen(k, n, aad, ref), m)) return false;
      const bad = ref.slice(); bad[bad.length - 1] ^= 1;
      try { nOpen(k, n, aad, bad); return false; } catch { /* tamper rejected, as required */ }
    }
    return true;
  } catch { return false; }
}
nativeSym = nativeSymSelfTest();
/** Tests: force noble (false) or native where available and self-tested (true). Returns whether native is active. */
export function useNativeSym(on: boolean): boolean { nativeSym = on && nativeSymSelfTest(); return nativeSym; }
export const nativeSymOn = (): boolean => nativeSym;

export const edPub = (seed: Uint8Array): Uint8Array => ed25519.getPublicKey(seed);
/**
 * Native Ed25519 when the host has Node's crypto (Node, Electron with Node integration): RFC 8032 signing is
 * deterministic, so the bytes equal the noble path (vectors replay through whichever path is active). Verification
 * keeps every strict check (B12) in JS and hands only the cofactorless equation to OpenSSL, which compares the
 * encoding of [S]B - [k]A with R byte for byte. Browsers and plain Workers use noble.
 */
type NodeCrypto = { createPrivateKey(o: unknown): unknown; createPublicKey(o: unknown): unknown; sign(a: null, m: Uint8Array, k: unknown): Uint8Array; verify(a: null, m: Uint8Array, k: unknown, s: Uint8Array): boolean };
const nodeCrypto: NodeCrypto | null = (() => {
  try { return (proc?.getBuiltinModule?.("node:crypto") as NodeCrypto | undefined) ?? null; } catch { return null; }
})();
let nativeOn = nodeCrypto !== null;
/** Tests: force the noble path (false) or the native path where available (true). Returns whether native is active. */
export function useNativeEd25519(on: boolean): boolean { nativeOn = on && nodeCrypto !== null && smallOrderEnc !== null; return nativeOn; }
export const nativeEd25519 = (): boolean => nativeOn;
const PKCS8_ED = unhexStr("302e020100300506032b657004220420"), SPKI_ED = unhexStr("302a300506032b6570032100");
function unhexStr(h: string) { const o = new Uint8Array(h.length / 2); for (let i = 0; i < o.length; i++) o[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16); return o; }
const nativePriv = new Map<string, unknown>();
/** RFC 8032 Ed25519 sign with the expanded key (or native key object) cached per seed (the device signs every op with one seed). */
const extCache = new Map<string, { prefix: Uint8Array; scalar: bigint; pointBytes: Uint8Array }>();
export function edSign(seed: Uint8Array, msg: Uint8Array): Uint8Array {
  const key = String.fromCharCode(...seed);
  if (nativeOn) {
    let k = nativePriv.get(key);
    if (!k) { k = nodeCrypto!.createPrivateKey({ key: cat(PKCS8_ED, seed), format: "der", type: "pkcs8" }); nativePriv.set(key, k); if (nativePriv.size > 64) nativePriv.delete(nativePriv.keys().next().value!); }
    return new Uint8Array(nodeCrypto!.sign(null, msg, k));
  }
  let e = extCache.get(key);
  if (!e) { const x = ed25519.utils.getExtendedPublicKey(seed); e = { prefix: x.prefix, scalar: x.scalar, pointBytes: x.pointBytes }; extCache.set(key, e); if (extCache.size > 64) extCache.delete(extCache.keys().next().value!); }
  const r = leToBig(sha512(cat(e.prefix, msg))) % L;
  const R = Point.BASE.multiply(r).toBytes();
  const k = leToBig(sha512(cat(R, e.pointBytes, msg))) % L;
  const S = (r + k * e.scalar) % L;
  const out = new Uint8Array(64); out.set(R, 0); let v = S; for (let i = 32; i < 64; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}
export const xPub = (priv: Uint8Array): Uint8Array => x25519.getPublicKey(priv);
/** X25519 with all-zero shared secret rejected (NEG-12). */
export function xShared(priv: Uint8Array, pub: Uint8Array): Uint8Array {
  let ss: Uint8Array;
  try { ss = x25519.getSharedSecret(priv, pub); } catch { throw new CryptoError("ERR_SIG_INVALID", "x25519 all-zero shared secret"); }
  if (isZero(ss)) throw new CryptoError("ERR_SIG_INVALID", "x25519 all-zero shared secret");
  return ss;
}

const Point = ed25519.Point;
const L = Point.Fn.ORDER;
const leToBig = (b: Uint8Array): bigint => { let v = 0n; for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) + BigInt(b[i]); return v; };

/**
 * Strict Ed25519 predicate (SPEC 5.3 B12): S < L; R and A canonical (y < p); neither of small order;
 * cofactorless [S]B == R + [k]A. Rejects NEG-09, NEG-10, NEG-11.
 */
// Decoded, checked (canonical y, not small order) public keys; signers repeat per op. The noble path builds the
// window-8 tables on a key's first noble verify (about 70 ms each); the native path never needs them (KILL-12).
type PubEntry = { pt: InstanceType<typeof Point>; tables?: boolean; native?: unknown };
const pubCache = new Map<string, PubEntry | null>();
function pubPoint(pub: Uint8Array): PubEntry | null {
  const k = String.fromCharCode(...pub);
  const hit = pubCache.get(k); if (hit !== undefined) { pubCache.delete(k); pubCache.set(k, hit); return hit; }
  let p: PubEntry | null = null;
  try { if (canonicalY(pub)) { const q = Point.fromBytes(pub, false); if (!q.isSmallOrder()) p = { pt: q }; } } catch { p = null; }
  pubCache.set(k, p); if (pubCache.size > 256) pubCache.delete(pubCache.keys().next().value!);
  return p;
}
/** Every encoding of the 8 small-order points with either sign bit (canonical y only; y >= p fails canonicalY first). */
const smallOrderEnc: Set<string> | null = (() => {
  try {
    const T = Point.fromBytes(unhexStr("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"), false);
    const out = new Set<string>(); let q = Point.ZERO;
    for (let i = 0; i < 8; i++) { const b = q.toBytes(); out.add(String.fromCharCode(...b)); b[31] ^= 0x80; out.add(String.fromCharCode(...b)); q = q.add(T); }
    if (!q.equals(Point.ZERO) || T.double().double().equals(Point.ZERO)) return null;   // T must have order exactly 8
    return out;
  } catch { return null; }
})();
if (smallOrderEnc === null) nativeOn = false;
export function edVerify(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  if (pub.length !== 32 || sig.length !== 64) return false;
  try {
    const Rb = sig.slice(0, 32);
    const S = leToBig(sig.slice(32));
    if (S >= L) return false;
    const Ae = pubPoint(pub); if (!Ae) return false;
    if (!canonicalY(Rb)) return false;
    if (nativeOn) {
      if (smallOrderEnc!.has(String.fromCharCode(...Rb))) return false;
      Ae.native ??= nodeCrypto!.createPublicKey({ key: cat(SPKI_ED, pub), format: "der", type: "spki" });
      return nodeCrypto!.verify(null, msg, Ae.native, sig);
    }
    if (!Ae.tables) { Ae.pt = Ae.pt.precompute(8, false); Ae.tables = true; }
    const Ap = Ae.pt;
    const Rp = Point.fromBytes(Rb, false);
    if (Rp.isSmallOrder()) return false;
    const k = leToBig(sha512(cat(Rb, pub, msg))) % L;
    // verification inputs are public: variable-time multiplication is fine; A carries precomputed tables
    const lhs = S === 0n ? Point.ZERO : Point.BASE.multiplyUnsafe(S);
    const kA = k === 0n ? Point.ZERO : Ap.multiplyUnsafe(k);
    return lhs.equals(Rp.add(kA));
  } catch {
    return false;
  }
}
const P = 2n ** 255n - 19n;
function canonicalY(b: Uint8Array): boolean {
  const c = b.slice(); c[31] &= 0x7f;
  return leToBig(c) < P;
}

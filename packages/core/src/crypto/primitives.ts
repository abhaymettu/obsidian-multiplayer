// OBRE-1 primitives (SPEC 5.0): SHA-256, HMAC-SHA256, HKDF-SHA256, BLAKE3, XChaCha20-Poly1305, strict Ed25519, X25519.
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 as nsha256, sha512 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { blake3 as nblake3 } from "@noble/hashes/blake3.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { A, cat, isZero } from "../util/bytes.js";

export const sha256 = (b: Uint8Array): Uint8Array => nsha256(b);
export const HMAC = (k: Uint8Array, ...m: Uint8Array[]): Uint8Array => hmac(nsha256, k, cat(...m));
export const HKDF = (ikm: Uint8Array, salt: Uint8Array, info: string | Uint8Array): Uint8Array =>
  hkdf(nsha256, ikm, salt, typeof info === "string" ? A(info) : info, 32);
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

export const aeadSeal = (k: Uint8Array, nonce: Uint8Array, aad: Uint8Array, pt: Uint8Array): Uint8Array => xchacha20poly1305(k, nonce, aad).encrypt(pt);
export function aeadOpen(k: Uint8Array, nonce: Uint8Array, aad: Uint8Array, ct: Uint8Array): Uint8Array {
  try { return xchacha20poly1305(k, nonce, aad).decrypt(ct); }
  catch { throw new CryptoError("ERR_COMMIT_MISMATCH", "AEAD open failed"); }
}

export const edPub = (seed: Uint8Array): Uint8Array => ed25519.getPublicKey(seed);
/**
 * Native Ed25519 when the host has Node's crypto (Node, Electron with Node integration): RFC 8032 signing is
 * deterministic, so the bytes equal the noble path (vectors replay through whichever path is active). Verification
 * keeps every strict check (B12) in JS and hands only the cofactorless equation to OpenSSL, which compares the
 * encoding of [S]B - [k]A with R byte for byte. Browsers and plain Workers use noble.
 */
type NodeCrypto = { createPrivateKey(o: unknown): unknown; createPublicKey(o: unknown): unknown; sign(a: null, m: Uint8Array, k: unknown): Uint8Array; verify(a: null, m: Uint8Array, k: unknown, s: Uint8Array): boolean };
const nodeCrypto: NodeCrypto | null = (() => {
  try { const p = (globalThis as { process?: { getBuiltinModule?: (n: string) => unknown } }).process; return (p?.getBuiltinModule?.("node:crypto") as NodeCrypto | undefined) ?? null; } catch { return null; }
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
// Decoded, checked (canonical y, not small order) public keys with precomputed tables; signers repeat per op.
type PubEntry = { pt: InstanceType<typeof Point>; native?: unknown };
const pubCache = new Map<string, PubEntry | null>();
function pubPoint(pub: Uint8Array): PubEntry | null {
  const k = String.fromCharCode(...pub);
  const hit = pubCache.get(k); if (hit !== undefined) { pubCache.delete(k); pubCache.set(k, hit); return hit; }
  let p: PubEntry | null = null;
  try { if (canonicalY(pub)) { const q = Point.fromBytes(pub, false); if (!q.isSmallOrder()) p = { pt: q.precompute(8, false) }; } } catch { p = null; }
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

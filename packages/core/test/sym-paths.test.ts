// The native SHA-256 / HMAC / HKDF / XChaCha20-Poly1305 path (node:crypto, when the host has it) and the noble path
// give identical bytes, and both reject every tampered ciphertext, AAD, nonce and key (draft-irtf-cfrg-xchacha A.3.1).
import { afterAll, describe, expect, it } from "vitest";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { unhex } from "../src/util/bytes.js";
import * as C from "../src/crypto/index.js";

const both = <T>(f: () => T): [T, T] => { C.useNativeSym(false); const a = f(); C.useNativeSym(true); const b = f(); return [a, b]; };
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
let x = 0x2545f491;
const rnd = (n: number) => { const o = new Uint8Array(n); for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; o[i] = x & 0xff; } return o; };

describe("symmetric native and noble paths agree", () => {
  afterAll(() => { C.useNativeSym(true); });
  it("node:crypto is available here and passes the load-time self-test, so the suite runs the native path", () => {
    expect(C.nativeSymOn()).toBe(true);
    expect(C.useNativeSym(true)).toBe(true);
  });
  it("XChaCha20-Poly1305 draft A.3.1 vector on both paths", () => {
    const pt = new TextEncoder().encode("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
    const aad = unhex("50515253c0c1c2c3c4c5c6c7"), k = unhex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
    const n = unhex("404142434445464748494a4b4c4d4e4f5051525354555657");
    const body = "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52e";
    const tag = "c0875924c1c7987947deafd8780acf49";
    const [a, b] = both(() => C.aeadSeal(k, n, aad, pt));
    expect([hex(a), hex(b)]).toEqual([body + tag, body + tag]);
    expect(both(() => hex(C.aeadOpen(k, n, aad, a)))).toEqual([hex(pt), hex(pt)]);
  });
  it("random seal / open: identical bytes, cross-open, every tamper rejected on both paths", () => {
    for (let i = 0; i < 96; i++) {
      const k = rnd(32), n = rnd(24), aad = rnd(i % 40), pt = rnd(i * 23);
      const [a, b] = both(() => C.aeadSeal(k, n, aad, pt));
      expect(hex(a)).toBe(hex(b));
      expect(hex(a)).toBe(hex(xchacha20poly1305(k, n, aad).encrypt(pt)));
      expect(both(() => hex(C.aeadOpen(k, n, aad, a)))).toEqual([hex(pt), hex(pt)]);
      const flip = a.slice(); flip[i % flip.length] ^= 1 << (i % 8);
      const k2 = k.slice(); k2[i % 32] ^= 1; const n2 = n.slice(); n2[i % 24] ^= 1; const aad2 = new Uint8Array([...aad, 0]);
      for (const [kk, nn, ad, ct] of [[k, n, aad, flip], [k2, n, aad, a], [k, n2, aad, a], [k, n, aad2, a], [k, n, aad, a.subarray(0, a.length - 1)]] as const)
        expect(both(() => { try { C.aeadOpen(kk, nn, ad, ct); return "opened"; } catch (e) { return (e as C.CryptoError).alert; } })).toEqual(["ERR_COMMIT_MISMATCH", "ERR_COMMIT_MISMATCH"]);
    }
  });
  it("SHA-256, multi-part HMAC and HKDF (empty and non-empty salt) are identical; outputs are fresh, exact buffers", () => {
    for (let i = 0; i < 64; i++) {
      const m = rnd(i * 37), k = rnd(i % 70), m2 = rnd(i), salt = i % 2 ? rnd(i) : new Uint8Array(0);
      expect(both(() => hex(C.sha256(m)))).toEqual([hex(C.sha256(m)), hex(C.sha256(m))]);
      const [h1, h2] = both(() => hex(C.HMAC(k, m, m2))); expect(h1).toBe(h2);
      const [d1, d2] = both(() => hex(C.HKDF(m, salt, `info-${i}`))); expect(d1).toBe(d2);
      const s = C.sha256(m); expect(s.byteOffset).toBe(0); expect(s.buffer.byteLength).toBe(32);
    }
  });
});

// The native Ed25519 path (node:crypto, when the host has it) and the noble path give the same bytes and the same
// strict verdicts (B12): signatures, NEG-09..NEG-11, small-order R, S >= L, y >= p, and random bit flips.
import { readFileSync } from "fs";
import { afterAll, describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { unhex } from "../src/util/bytes.js";
import * as C from "../src/crypto/index.js";

const V = JSON.parse(readFileSync(new URL("../../../contracts/obre1-vectors.json", import.meta.url), "utf8"));
const NB = V.negative_bytes;
const L = ed25519.Point.Fn.ORDER;
const both = <T>(f: () => T): [T, T] => { C.useNativeEd25519(false); const a = f(); C.useNativeEd25519(true); const b = f(); return [a, b]; };
let x = 0x9e3779b9;
const rnd = (n: number) => { const o = new Uint8Array(n); for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; o[i] = x & 0xff; } return o; };

describe("Ed25519 native and noble paths agree", () => {
  afterAll(() => { C.useNativeEd25519(true); });
  it("node:crypto is available here, so the native path is the one the suite runs", () => {
    expect(C.useNativeEd25519(true)).toBe(true);
  });
  it("KILL-12: a first verify under each of 40 new author keys on the native path builds no noble tables (< 400 ms)", () => {
    expect(C.useNativeEd25519(true)).toBe(true);
    const keys = Array.from({ length: 40 }, () => rnd(32)), msg = rnd(64);
    const sigs = keys.map((k) => C.edSign(k, msg)), pubs = keys.map((k) => C.edPub(k));
    const t0 = performance.now();
    for (let i = 0; i < keys.length; i++) expect(C.edVerify(pubs[i]!, msg, sigs[i]!)).toBe(true);
    const ms = performance.now() - t0;
    // a window-8 precompute is about 70 ms per key: a swarm of new peers stalled the receiver for seconds
    expect(ms).toBeLessThan(400);
    // the noble path still verifies the same keys (its tables are built there, on first use)
    C.useNativeEd25519(false);
    for (let i = 0; i < 3; i++) expect(C.edVerify(pubs[i]!, msg, sigs[i]!)).toBe(true);
    C.useNativeEd25519(true);
  });
  it("sign bytes are identical and both paths verify both outputs", () => {
    for (let i = 0; i < 64; i++) {
      const seed = rnd(32), msg = rnd(i * 7), pub = C.edPub(seed);
      const [a, b] = both(() => C.edSign(seed, msg));
      expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
      expect(both(() => C.edVerify(pub, msg, a))).toEqual([true, true]);
    }
  });
  for (const id of ["NEG-09", "NEG-10", "NEG-11"]) it(`${id} rejected on both paths`, () => {
    const v = NB[id];
    expect(both(() => C.edVerify(unhex(v.pub), unhex(v.msg), unhex(v.sig)))).toEqual([false, false]);
  });
  it("mutations: bit flips, S + L, every small-order R, R with y >= p: same verdict on both paths (all false)", () => {
    const seed = rnd(32), msg = rnd(100), pub = C.edPub(seed);
    const sig = C.edSign(seed, msg);
    const cases: Uint8Array[] = [];
    for (let i = 0; i < 512; i += 5) { const s = sig.slice(); s[i >> 3] ^= 1 << (i & 7); cases.push(s); }
    { let S = 0n; for (let i = 63; i >= 32; i--) S = (S << 8n) + BigInt(sig[i]!); S += L; const s = sig.slice(); for (let i = 32; i < 64; i++) { s[i] = Number(S & 0xffn); S >>= 8n; } cases.push(s); }
    const T = ed25519.Point.fromBytes(unhex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"), false);
    let q = ed25519.Point.ZERO;
    for (let i = 0; i < 8; i++) { const R = q.toBytes(); const s = sig.slice(); s.set(R, 0); cases.push(s); const s2 = s.slice(); s2[31] ^= 0x80; cases.push(s2); q = q.add(T); }
    { const s = sig.slice(); s.fill(0xff, 0, 31); s[31] = 0x7f; s[0] = 0xee; cases.push(s); }   // y = p - 1 + ... >= p
    for (const s of cases) expect(both(() => C.edVerify(pub, msg, s))).toEqual([false, false]);
    // a small-order public key is refused on both paths too
    expect(both(() => C.edVerify(T.toBytes(), msg, sig))).toEqual([false, false]);
  });
});

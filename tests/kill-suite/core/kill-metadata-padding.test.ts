// P0-10 B6: attachment final chunks pad to the Padme length, not a flat 4 KiB multiple. Across 1 B to 50 MB the
// overhead stays at most 12%, the padded length has the right number of zero low bits, encrypt/decrypt round
// trips exactly, and a captured wire transcript carries zero plaintext path or title bytes.
import { describe, expect, it } from "vitest";
import * as C from "../../../packages/core/src/crypto/index.js";
import { ByzRelay, FakeClock, makePeer, MemEditor } from "../harness/index.js";

/** jedisct1/go-padme-padding reference: e = bitlen-1, s = bitlen(e), z = e - s, round up to a multiple of 2^z. */
export const padmeLen = (len: number): number => {
  if (len <= 0) return 0;
  const e = 31 - Math.clz32(len);
  const s = e === 0 ? 0 : 32 - Math.clz32(e);
  const z = e - s;
  const mask = (1 << z) - 1;
  return (len + mask) & ~mask;
};
const zeroLowBits = (n: number): number => { let z = 0; while (n > 0 && (n & 1) === 0) { z++; n >>= 1; } return z; };

describe("kill-metadata-padding: Padme blob padding", () => {
  it("final chunk padded length follows Padme invariants from 1 B to 50 MB", async () => {
    const cek = new Uint8Array(32).fill(1), roomId = new Uint8Array(32).fill(2), blobId = new Uint8Array(16).fill(3);
    const CHUNK = 1048576;
    for (const size of [1, 2, 9, 15, 16, 17, 33, 63, 65, 129, 130, 1000, 4095, 4096, 4097, 65536, 1 << 20, (1 << 20) + 1, 5 * (1 << 20), CHUNK - 1, CHUNK, CHUNK + 1, 50 * (1 << 20) - 1337]) {
      const pt = new Uint8Array(size); crypto.getRandomValues(pt.subarray(0, Math.min(size, 4096)));
      const enc = await C.encryptBlob(cek, roomId, blobId, pt);
      const n = Math.ceil(Math.max(size, 1) / CHUNK);
      const lastPt = size - (n - 1) * CHUNK;
      const wantLast = padmeLen(lastPt + 1);
      const wantTotal = (n - 1) * (CHUNK + 16) + wantLast + 16;
      expect(enc.object.length, `size ${size}`).toBe(wantTotal);
      // Padme's own overhead invariant: the padded length never exceeds 1.12x its input (content plus marker)
      const x = lastPt + 1;
      expect((wantLast - x) / x, `size ${size} overhead`).toBeLessThanOrEqual(0.12 + 1e-9);
      // the padded length is a multiple of 2^z: at least z zero low bits
      const e = 31 - Math.clz32(Math.max(lastPt + 1, 1));
      const sbits = e === 0 ? 0 : 32 - Math.clz32(e);
      const z = Math.max(e - sbits, 0);
      expect(zeroLowBits(wantLast), `size ${size} zero bits`).toBeGreaterThanOrEqual(z);
      // round trip exact
      const dec = await C.decryptBlob(cek, roomId, blobId, enc.object, { size, rootHash: enc.rootHash });
      expect(dec.length).toBe(size);
      expect(Buffer.from(dec.subarray(0, 4096)).equals(Buffer.from(pt.subarray(0, 4096)))).toBe(true);
    }
  });

  it("no plaintext path or title bytes in a captured wire transcript", async () => {
    const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
    const peer = (name: string, seed: number) => makePeer(byz.view(name), clock, seed, { name });
    const alice = peer("alice", 901);
    const sa = await alice.engine.createShare("notes/secret-tax-plan.md", "note");
    await clock.advance(200);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/secret-tax-plan.md", ea);
    const at = ea.doc.length; ba.local([{ from: at, to: at, insert: "offshore details" }]); ea.doc += "offshore details";
    await clock.advance(200);
    const bob = peer("bob", 902);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/secret-tax-plan.md");
    await clock.advance(500);
    expect(sb.state).toBe("live");
    // scan every frame the relay delivered and everything it received for plaintext path or title fragments
    const needles = ["secret-tax-plan", "tax-plan", "offshore", "notes/"];
    const scan = (bytes: Uint8Array) => {
      const txt = Buffer.from(bytes).toString("latin1");
      return needles.filter((n) => txt.includes(n));
    };
    for (const [, frames] of byz.seen) for (const f of frames) expect(scan(f)).toEqual([]);
    for (const [, sends] of byz.sent) for (const s of sends) expect(scan(s.frame)).toEqual([]);
  });
});

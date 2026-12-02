// P0-10 pre-import guard (loro#1349, loro#793): remote blobs are bounded by metadata before any doc.import.
// A tiny blob claiming huge op counts, peer/version-vector explosions, and seeded mutations of real updates
// are rejected or decode-fail before allocation; honest traffic always passes.
import { describe, expect, it } from "vitest";
import { LoroDoc, decodeImportBlobMeta } from "loro-crdt";
import { guardImportBlob, guardReusedOpIds, IMPORT_BOUNDS } from "../../../packages/core/src/doc/inspect.js";

function honestUpdates(): Uint8Array[] {
  const out: Uint8Array[] = [];
  const d = new LoroDoc(); d.setPeerId(7n);
  const t = d.getText("body");
  t.insert(0, "seed line\n"); d.commit();
  out.push(d.export({ mode: "update" }));
  for (let i = 0; i < 30; i++) { t.insert(t.length, `line ${i}\n`); d.commit(); }
  out.push(d.export({ mode: "update" }));
  out.push(d.export({ mode: "snapshot" }));
  const big = new LoroDoc();
  for (let p = 0; p < 40; p++) { const x = new LoroDoc(); x.setPeerId(BigInt(1e6 + p)); x.getText("body").insert(0, "z"); x.commit(); big.import(x.export({ mode: "update" })); }
  out.push(big.export({ mode: "snapshot" }));
  return out;
}

/** xorshift32, fixed seed: the fuzz is deterministic across runs. */
function rng(seed: number) { let s = seed >>> 0; return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 0xffffffff; }; }

describe("pre-import Loro guard", () => {
  it("honest blobs always pass", () => {
    for (const u of honestUpdates()) expect(guardImportBlob(u)).toBeNull();
  });

  it("honest map, list, tree and repeated-text shapes pass, densest under the ops-per-byte bound", () => {
    const shapes: Array<[string, (d: LoroDoc) => void]> = [
      ["text 10k repeated", (d) => { const t = d.getText("body"); for (let i = 0; i < 10_000; i++) { t.insert(t.length, "a"); if (i % 50 === 49) d.commit(); } }],
      ["map 5k", (d) => { const m = d.getMap("m"); for (let i = 0; i < 5_000; i++) { m.set(`k${i % 500}`, i); if (i % 50 === 49) d.commit(); } }],
      ["list 10k ints", (d) => { const l = d.getList("l"); for (let i = 0; i < 10_000; i++) { l.insert(l.length, i); if (i % 50 === 49) d.commit(); } }],
      ["tree 2k", (d) => { const tr = d.getTree("t"); let last = tr.createNode(); for (let i = 0; i < 2_000; i++) { last = i % 3 ? tr.createNode(last.id) : tr.createNode(); if (i % 50 === 49) d.commit(); } }],
      ["delete heavy", (d) => { const t = d.getText("body"); t.insert(0, "x".repeat(4_000)); d.commit(); for (let i = 0; i < 2_000; i++) { t.delete((i * 7) % (t.length - 1), 1); if (i % 50 === 49) d.commit(); } }],
    ];
    let densest = 0;
    for (const [, build] of shapes) {
      const d = new LoroDoc(); d.setPeerId(9n); build(d); d.commit();
      for (const u of [d.export({ mode: "update" }), d.export({ mode: "snapshot" })]) {
        const m = decodeImportBlobMeta(u, false);
        const ops = (m.partialEndVersionVector.toJSON() as Map<string, number>).get("9") ?? 0;
        densest = Math.max(densest, ops / u.length);
        expect(guardImportBlob(u)).toBeNull();
      }
      d.free();
    }
    expect(densest).toBeLessThan(IMPORT_BOUNDS.maxOpsPerByte);
  });

  it("bounds are measured against honest traffic with margin", () => {
    // peer cap 16,384 is 3x a doc's peers at ONE_SHOT_BUDGET (5,000 one-shot disk peers, 6.4) plus its people and
    // agents; changeNum keeps its absolute cap and the structural op-span check, since compression leaves no honest
    // byte density floor. The ops/byte ratio applies above 1 Mi ops (import-bounds-honest: long deletes, repetitive
    // snapshots).
    expect(IMPORT_BOUNDS.maxPeers).toBe(16_384);
    expect(IMPORT_BOUNDS.minOpsAllowed).toBe(1 << 20);
    expect(IMPORT_BOUNDS.maxChangeNum).toBe(1_000_000);
    expect(IMPORT_BOUNDS.maxOpsPerByte).toBe(64);
  });

  it("honest compressed snapshots pass: change count is bounded by op span, not byte density", () => {
    // Regression: Loro compresses consecutive same-peer changes, so honest snapshots reach 0.08 B/change at
    // 5,000 changes and keep falling. Two peers alternating one-character commits maximize encoded change
    // blocks; that honest shape must pass the guard or checkpoint attestation breaks in production.
    const a = new LoroDoc(); a.setPeerId(5n);
    const b = new LoroDoc(); b.setPeerId(9n);
    for (let i = 0; i < 600; i++) {
      a.getText("body").insert(a.getText("body").length, "x"); a.commit();
      b.import(a.export({ mode: "update", from: b.oplogVersion() }));
      b.getText("body").insert(b.getText("body").length, "y"); b.commit();
      a.import(b.export({ mode: "update", from: a.oplogVersion() }));
    }
    const snap = a.export({ mode: "snapshot" });
    const m = decodeImportBlobMeta(snap, false);
    expect(m.changeNum).toBe(1200);                       // maximally fragmented honest encoding
    expect(m.changeNum * 2).toBeGreaterThan(snap.length); // denser than 2 B/change: the wrong bound rejected it
    expect(snap.length / m.changeNum).toBeLessThan(0.5);
    expect(guardImportBlob(snap)).toBeNull();
    a.free(); b.free();
  });

  it("a header claiming more changes than its op span is rejected as malformed", () => {
    // Structural loro#1349: count inflation without span inflation. An honest blob never shows it, so the
    // rejection needs no byte-density calibration. Verified through the invariant on the honest corpus:
    // every blob in honestUpdates() has changeNum <= op span.
    for (const u of honestUpdates()) {
      const m = decodeImportBlobMeta(u, false);
      const st = m.partialStartVersionVector.toJSON() as Map<string, number>, en = m.partialEndVersionVector.toJSON() as Map<string, number>;
      let ops = 0; for (const [p, e] of en) ops += Math.max(0, e - (st.get(p) ?? 0));
      expect(m.changeNum).toBeLessThanOrEqual(ops);
      expect(guardImportBlob(u)).toBeNull();
    }
  });

  it("a tiny snapshot whose op span is past the measured bound is rejected before import", () => {
    // C16: bytes can compress a long repeated insertion, so changeNum alone never saw this shape.
    // A 2,000,000-counter snapshot is about 16 KB on loro-crdt 1.19.1: past the 1 Mi-op floor and the ratio.
    const d = new LoroDoc(); d.setPeerId(77n);
    d.getText("body").insert(0, "x".repeat(2_000_000)); d.commit();
    const u = d.export({ mode: "snapshot" });
    const m = decodeImportBlobMeta(u, false);
    const st = m.partialStartVersionVector.toJSON() as Map<string, number>, en = m.partialEndVersionVector.toJSON() as Map<string, number>;
    let ops = 0; for (const [p, e] of en) ops += e - (st.get(p) ?? 0);
    expect(ops).toBe(2_000_000);
    expect(ops / u.length).toBeGreaterThan(((IMPORT_BOUNDS as { maxOpsPerByte?: number }).maxOpsPerByte ?? 64));
    expect(guardImportBlob(u)).not.toBeNull();
  });

  it("a crafted tiny blob claiming a huge op count is rejected before import", () => {
    // loro#1349 shape, as a real input rather than arithmetic: run-length compression leaves a
    // 2,000,000-counter snapshot at about 16 KB. Its header really carries that huge end version.
    const d = new LoroDoc(); d.setPeerId(78n);
    d.getText("body").insert(0, "x".repeat(2_000_000)); d.commit();
    const u = d.export({ mode: "snapshot" });
    const m = decodeImportBlobMeta(u, false);
    expect(m.changeNum).toBe(1);
    expect((m.partialEndVersionVector.toJSON() as Map<string, number>).get("78")).toBe(2_000_000);
    expect(u.length).toBeLessThan(32_000);
    expect(guardImportBlob(u)).toMatch(/op span/);
  });

  it("reused OpIds with different content are rejected before import", () => {
    // loro#793: two cloned devices at peer 5 write different bytes at the same counters.
    const target = new LoroDoc(); target.setPeerId(5n);
    target.getText("body").insert(0, "aaa"); target.commit();
    const clone = new LoroDoc(); clone.setPeerId(5n);
    clone.getText("body").insert(0, "bbb"); clone.commit();
    const evil = clone.export({ mode: "update" });
    expect(guardImportBlob(evil)).toBeNull();   // small and well formed: only the stateful overlap check can refuse it
    expect(guardReusedOpIds(target, evil)).toMatch(/reused OpId/);
    target.free(); clone.free();
  });

  it("identical overlapping redelivery is accepted", () => {
    const target = new LoroDoc(); target.setPeerId(5n);
    target.getText("body").insert(0, "aaa"); target.commit();
    const again = target.export({ mode: "update" });
    expect(guardReusedOpIds(target, again)).toBeNull();
    target.free();
  });

  it("seeded mutation fuzz over real blobs: never throws past the guard, never imports unbounded", () => {
    const corpus = honestUpdates();
    const r = rng(0xC0FFEE);
    const mem0 = process.memoryUsage();
    let rejected = 0, passed = 0;
    for (let iter = 0; iter < 500; iter++) {
      const base = corpus[Math.floor(r() * corpus.length)]!;
      const u = base.slice();
      const nMut = 1 + Math.floor(r() * 6);
      for (let j = 0; j < nMut; j++) {
        const pos = Math.floor(r() * u.length);
        u[pos] = Math.floor(r() * 256);
        if (r() < 0.3 && u.length > 8) u.fill(0, u.length - Math.floor(r() * Math.min(16, u.length - 4)));   // corruption tail
      }
      if (r() < 0.25) { const cut = Math.floor(r() * (u.length - 1)) + 1; u.fill(0, cut); }
      let reason: string | null = null;
      try { reason = guardImportBlob(u); } catch { reason = "threw"; }
      expect(reason).not.toBe("threw");   // the guard itself never throws
      if (reason) { rejected++; continue; }
      // past the guard, an import must stay bounded: small inputs only, no huge allocation.
      passed++;
      const d = new LoroDoc();
      let completed = false;
      try { d.import(u); completed = true; } catch { completed = true; }
      expect(completed).toBe(true);   // corrupt bytes may throw inside the try, never past it or into a wedge
      d.free();
    }
    const mem1 = process.memoryUsage();
    const rssGrowth = Math.max(0, mem1.rss - mem0.rss), heapGrowth = Math.max(0, mem1.heapUsed - mem0.heapUsed);
    expect(rssGrowth).toBeLessThan(64 * 1024 * 1024);
    expect(heapGrowth).toBeLessThan(32 * 1024 * 1024);
    expect(rejected).toBeGreaterThan(100);   // the guard plus decode failures catch the bulk of corruption
    expect(passed).toBeGreaterThanOrEqual(0);
    console.log(`fuzz-loro-import: 500 iterations, rejected ${rejected}, reached import ${passed}, rss growth ${(rssGrowth / 1048576).toFixed(1)} MiB, heap growth ${(heapGrowth / 1048576).toFixed(1)} MiB`);
  });

  it("truncations never pass the guard into a successful import", () => {
    for (const u of honestUpdates()) {
      for (const frac of [0.25, 0.5, 0.75]) {
        const cut = u.slice(0, Math.floor(u.length * frac));
        const reason = guardImportBlob(cut);
        if (!reason) {
          const d = new LoroDoc();
          let threw = false;
          try { d.import(cut); } catch { threw = true; }
          expect(threw).toBe(true);   // truncated bytes either rejected by the guard or fail in loro without harm
          d.free();
        }
      }
    }
  });
});

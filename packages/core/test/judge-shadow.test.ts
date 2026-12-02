// P0-2: the persistent judge shadow reads exactly what a fork per entry reads, forks once per doc in steady state,
// and rebuilds when it cannot be a prefix of the accepted doc. TextLog rebuilds every text the old textAt map held.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { Shadows, scratchJudge, type Scratch } from "../src/doc/inspect.js";
import { TextLog, applyTD } from "../src/worker/host.js";
import type { TextDelta } from "../src/ports.js";

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const strip = (sc: Scratch) => ({ spans: sc.spans, changes: sc.changes, error: !!sc.error });

describe("judge shadow (P0-2)", () => {
  it("reads the same entries as scratchJudge over 300 entries from 3 writers, with 1 fork", () => {
    const r = rng(3);
    const src = new LoroDoc(); src.setPeerId(1n); src.getText("body").insert(0, "seed\n"); src.commit();
    const ws = [2n, 3n, 4n].map((p) => { const w = src.forkAt(src.frontiers()); w.setPeerId(p); return w; });
    const sh = new Shadows();
    for (let i = 0; i < 300; i++) {
      const w = ws[Math.floor(r() * ws.length)]!;
      w.import(src.export({ mode: "update", from: w.oplogVersion() }));
      const from = w.oplogVersion(); const t = w.getText("body");
      t.insert(Math.floor(r() * (t.length + 1)), `x${i}`); if (r() < 0.3) w.getMap("meta").set("k", i); w.commit({ message: `m${i}` });
      const u = w.export({ mode: "update", from });
      let a: Scratch | null = null, b: Scratch | null = null, ta = "", tb = "";
      scratchJudge(src, [u], (_i, sc, f) => { a = sc; ta = f.getText("body").toString(); return true; });
      sh.judge("d", src, u, (_i, sc, f) => { b = sc; tb = f.getText("body").toString(); return true; });
      expect(strip(b!)).toEqual(strip(a!)); expect(tb).toBe(ta);
      src.import(u);
      if (r() < 0.1) { src.getText("body").insert(0, "L"); src.commit(); }    // local edits between entries
    }
    expect(sh.forks).toBe(1);
  });
  it("a rejected entry never reaches the next judge; a renewed doc keeps the shadow, a doc with other history rebuilds", () => {
    const src = new LoroDoc(); src.setPeerId(1n); src.getText("body").insert(0, "a"); src.commit();
    const w = src.forkAt(src.frontiers()); w.setPeerId(2n);
    const mk = (s: string) => { const from = w.oplogVersion(); w.getText("body").insert(w.getText("body").length, s); w.commit(); return w.export({ mode: "update", from }); };
    const sh = new Shadows();
    const bad = mk("BAD");
    expect(sh.judge("d", src, bad, () => false)).toBe(false);
    // another writer on the accepted state: its judge must not see BAD
    const w2 = src.forkAt(src.frontiers()); w2.setPeerId(3n);
    const from = w2.oplogVersion(); w2.getText("body").insert(1, "ok"); w2.commit(); const good = w2.export({ mode: "update", from });
    let text = "";
    expect(sh.judge("d", src, good, (_i, _sc, f) => { text = f.getText("body").toString(); return true; })).toBe(true);
    expect(text).toBe("aok");
    expect(sh.forks).toBe(2);
    src.import(good);
    const fresh = new LoroDoc(); fresh.import(src.export({ mode: "snapshot" }));
    const w3 = fresh.forkAt(fresh.frontiers()); w3.setPeerId(5n);
    const f3 = w3.oplogVersion(); w3.getText("body").insert(0, "Z"); w3.commit();
    sh.judge("d", fresh, w3.export({ mode: "update", from: f3 }), (_i, _sc, f) => { text = f.getText("body").toString(); return true; });
    expect(text).toBe("Zaok");
    expect(sh.forks).toBe(2);                       // same oplog (DocSet.renew): the shadow rebinds, no fork
    const other = new LoroDoc(); other.setPeerId(7n); other.getText("body").insert(0, "q"); other.commit();
    const w4 = other.forkAt(other.frontiers()); w4.setPeerId(8n);
    const f4 = w4.oplogVersion(); w4.getText("body").insert(1, "r"); w4.commit();
    sh.judge("d", other, w4.export({ mode: "update", from: f4 }), (_i, _sc, f) => { text = f.getText("body").toString(); return true; });
    expect(text).toBe("qr");
    expect(sh.forks).toBe(3);                       // concurrent history: rebuilt
  });
  it("holds at most cap shadows and drop() frees one", () => {
    const sh = new Shadows(2);
    for (let i = 0; i < 5; i++) { const d = new LoroDoc(); d.getText("body").insert(0, "x"); d.commit(); const w = d.forkAt(d.frontiers()); const f = w.oplogVersion(); w.getText("body").insert(0, "y"); w.commit(); sh.judge(`d${i}`, d, w.export({ mode: "update", from: f }), () => true); }
    expect(sh.size).toBe(2);
    sh.drop("d4"); expect(sh.size).toBe(1);
  });
  it("judgeMany reads runs like scratchJudge (rejections included), renew-style doc swaps keep the shadow", () => {
    const r = rng(9);
    let src = new LoroDoc(); src.setPeerId(1n); src.getText("body").insert(0, "seed\n"); src.commit();
    const ws = [2n, 3n].map((p) => { const w = src.forkAt(src.frontiers()); w.setPeerId(p); return w; });
    const sh = new Shadows();
    let drops = 0;
    for (let run = 0; run < 40; run++) {
      const ups: Uint8Array[] = [];
      for (let j = 0; j < 1 + Math.floor(r() * 5); j++) {
        const w = ws[Math.floor(r() * ws.length)]!; const from = w.oplogVersion(); const t = w.getText("body");
        t.insert(Math.floor(r() * (t.length + 1)), `r${run}.${j}`); w.commit(); ups.push(w.export({ mode: "update", from }));
      }
      const reject = ups.map(() => r() < 0.2);
      const a: unknown[] = [], b: unknown[] = [];
      const ka = scratchJudge(src, ups, (i, sc, f) => { a.push([strip(sc), f.getText("body").toString()]); if (reject[i] || sc.changes === null) drops++; return !reject[i]; });
      const kb = sh.judgeMany("d", src, ups, (i, sc, f) => { b.push([strip(sc), f.getText("body").toString()]); return !reject[i]; });
      expect(kb).toEqual(ka); expect(b).toEqual(a);
      const kept = ups.filter((_u, i) => ka[i]); if (kept.length) src.importBatch(kept);
      for (const w of ws) w.import(src.export({ mode: "update", from: w.oplogVersion() }));
      if (run % 10 === 9) { const fresh = new LoroDoc(); fresh.setPeerId(1n); fresh.import(src.export({ mode: "snapshot" })); src = fresh; }   // DocSet.renew()
    }
    // a build only for the first judge and after an entry that was rejected or pending (a writer whose own entry was
    // rejected keeps building on it, so its later entries miss deps); renew swaps every 10 runs cost nothing
    expect(drops).toBeGreaterThan(0);
    expect(sh.forks).toBeLessThanOrEqual(1 + drops);
  });
});

describe("TextLog (P0-2 EdProxy)", () => {
  it("textAt(k) equals the full-text map it replaced over 2,000 random steps with trims", () => {
    const r = rng(9);
    let model = "hello world\n".repeat(20);
    const log = new TextLog(); log.reset(0);
    const snaps = new Map<number, string>([[0, model]]);
    let rv = 0;
    const rand = (): TextDelta[] => { const out: TextDelta[] = []; let at = 0; const k = 1 + Math.floor(r() * 3); for (let j = 0; j < k && at <= model.length; j++) { const from = at + Math.floor(r() * Math.max(1, (model.length - at) / k)); const to = Math.min(model.length, from + Math.floor(r() * 4)); out.push({ from, to, insert: r() < 0.7 ? "ab😀".slice(0, 1 + Math.floor(r() * 3)) : "" }); at = to + 1; } return out.filter((c) => c.from <= model.length); };
    for (let i = 0; i < 2000; i++) {
      const p = r();
      if (p < 0.45) { const cs = rand(); const pre = model; model = applyTD(pre, cs); rv++; log.push(pre, cs, rv); snaps.set(rv, model); }
      else if (p < 0.85) { const cs = rand(); const pre = model; model = applyTD(pre, cs); log.push(pre, cs, null); }
      else { const keys = [...snaps.keys()]; const k = keys[Math.floor(r() * keys.length)]!; log.trim(k); for (const x of keys) if (x < k) snaps.delete(x); }
      for (const [k, t] of snaps) expect(log.textAt(k, model)).toBe(t);
    }
  });
  it("50 remote batches in flight on a 1 MB note hold deltas, not 50 copies", () => {
    let model = "x".repeat(1 << 20); const log = new TextLog(); log.reset(0);
    for (let k = 1; k <= 50; k++) { const cs = [{ from: k * 100, to: k * 100 + 1, insert: "y" }]; const pre = model; model = applyTD(pre, cs); log.push(pre, cs, k); }
    expect(log.held()).toBeLessThan(4096);
    expect(log.textAt(0, model)).toBe("x".repeat(1 << 20));
  });
});

// LOAD-01 (core hardening 2026-11-30): loro-crdt 1.19.1 keeps 9 to 17 KB of WASM memory inside a doc for every
// snapshot export that follows new changes, until that LoroDoc is freed (plain node, 300-line note, 3,000 one-line
// edits: a snapshot after each edit grew 26.3 MiB, after every 100th 0.8 MiB, none 0.6 MiB). persistDocs exports each
// changed hot doc once per persist tick, so a doc under steady agent edits grew without bound. DocSet.snapshots()
// rebuilds an unbound hot doc from the snapshot it just exported every RENEW_EXPORTS exports; a doc it cannot rebuild
// (bound editor, UndoManager, index or policy doc) persists through a shadow copy that is rebuilt instead.
// The wasm probe must load before Loro does: imported first.
import "./wasm-test-probe.js";
import { wasmMemoryBytes } from "../src/worker/wasm-probe.js";
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { DocSet } from "../src/doc/docs.js";

const MiB = 1048576;
const body = Array.from({ length: 300 }, (_, i) => `line ${i} lorem ipsum dolor sit amet, consectetur adipiscing elit`).join("\n") + "\n";
const edit = (ds: DocSet, id: Uint8Array, k: number) => {
  const t = ds.get(id).getText("body"); const L = t.toString().split("\n"); L[(k * 7) % 290] = `edit ${k}`;
  t.update(L.join("\n")); t.free(); ds.get(id).commit();
};

describe("persist tick snapshot exports (LOAD-01)", () => {
  it("1,500 edit + persist rounds on one hot doc keep WASM linear memory flat", () => {
    let updates = 0;
    const ds = new DocSet(7n, { localUpdate() { updates++; }, changed() {} });
    const id = new Uint8Array(16).fill(3);
    const t0 = ds.get(id).getText("body"); t0.insert(0, body); t0.free(); ds.get(id).commit();
    ds.snapshots();
    let warm = 0;
    for (let k = 0; k < 1500; k++) {
      edit(ds, id, k);
      expect(ds.snapshots().length).toBe(1);
      if (k === 100) warm = wasmMemoryBytes() ?? 0;
    }
    const grew = ((wasmMemoryBytes() ?? 0) - warm) / MiB;
    console.log(`[docs-persist-memory] grew=${grew.toFixed(1)} MiB over 1,400 edit + snapshot rounds`);
    expect(wasmMemoryBytes()).not.toBeNull();
    expect(grew).toBeLessThan(4);
    // the rebuilt doc is the same doc: every edit in it, the local update subscription still wired
    const text = ds.text(id);
    expect(text).toContain("edit 1499"); expect(text.split("\n").length).toBe(301);
    const before = updates; edit(ds, id, 1500); expect(updates).toBe(before + 1);
  });

  it("a pinned doc with an UndoManager: 1,500 edit + persist rounds keep WASM memory flat, each snapshot exact", () => {
    const ds = new DocSet(7n, { localUpdate() {}, changed() {} });
    const id = new Uint8Array(16).fill(5);
    const doc = ds.get(id); ds.pin(id); ds.undo(id);
    const t0 = doc.getText("body"); t0.insert(0, body); t0.free(); doc.commit();
    ds.snapshots();
    let warm = 0;
    for (let k = 0; k < 1500; k++) {
      edit(ds, id, k);
      const [[, snap]] = ds.snapshots() as [[Uint8Array, Uint8Array]];
      if (k % 97 === 0 || k === 1499) {
        const back = new LoroDoc(); back.import(snap);
        expect(back.getText("body").toString()).toBe(ds.text(id));
        back.free();
      }
      if (k === 100) warm = wasmMemoryBytes() ?? 0;
    }
    const grew = ((wasmMemoryBytes() ?? 0) - warm) / MiB;
    console.log(`[docs-persist-memory] pinned grew=${grew.toFixed(1)} MiB over 1,400 edit + snapshot rounds`);
    expect(ds.get(id)).toBe(doc);
    expect(grew).toBeLessThan(4);
  });

  it("a pinned (bound) doc keeps its LoroDoc object: nothing outside DocSet sees a swap", () => {
    const ds = new DocSet(7n, { localUpdate() {}, changed() {} });
    const id = new Uint8Array(16).fill(4);
    const doc = ds.get(id); ds.pin(id);
    for (let k = 0; k < 200; k++) { edit(ds, id, k); ds.snapshots(); }
    expect(ds.get(id)).toBe(doc);
    ds.unpin(id);
    for (let k = 200; k < 400; k++) { edit(ds, id, k); ds.snapshots(); }
    expect(ds.get(id)).not.toBe(doc);
    expect(ds.text(id)).toContain("edit 399");
  });
});

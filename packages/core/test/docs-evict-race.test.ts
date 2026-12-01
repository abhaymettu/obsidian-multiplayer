// BUILD-1 design-gate plain 11: DocSet.evict queues putSnap(k, snap) on its serial chain while persistDocs writes hot
// snapshots to the store directly. A doc evicted, hydrated again from the in-memory snapshot and edited, then
// persisted before the eviction's write ran, had its newer snapshot overwritten by the older one.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { DocSet, type DocStoreIO } from "../src/doc/docs.js";

const idOf = (i: number) => { const b = new Uint8Array(16); b[0] = 2; b[15] = i; return b; };
const k = (id: Uint8Array) => [...id].map((x) => x.toString(16).padStart(2, "0")).join("");
const textOf = (s: Uint8Array | undefined) => { const d = new LoroDoc(); if (s) d.import(s); const t = d.getText("body").toString(); d.free(); return t; };

describe("evict vs persist ordering (plain 11)", () => {
  it("the store keeps the newest snapshot when a persist overtakes a queued eviction write", async () => {
    const snaps = new Map<string, Uint8Array>();
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    const io: DocStoreIO = {
      async getSnap(x) { return snaps.get(x) ?? null; },
      async putSnap(x, v) { await gate; snaps.set(x, v); },           // the eviction write is slow (a busy IndexedDB)
      async getPend() { return null; }, async putPend() {}, async delPend() {},
    };
    const ds = new DocSet(7n, { localUpdate() {}, changed() {} });
    ds.io = io; ds.cap = 1;
    const a = idOf(1), b = idOf(2);
    ds.get(a).getText("body").insert(0, "v1\n"); ds.get(a).commit();
    ds.get(b);                                                          // over the cap: a is evicted, its write queued
    expect(ds.isHot(a)).toBe(false);
    ds.get(a).getText("body").insert(3, "v2\n"); ds.get(a).commit();  // hydrated from the cached snapshot, edited
    // persistDocs: export the hot docs and write them straight to the store
    const out = ds.snapshots();
    for (const [id, s] of out) if (ds.isLatestSnapshot(id, s)) snaps.set(k(id), s);
    expect(textOf(snaps.get(k(a)))).toBe("v1\nv2\n");
    open(); await ds.spill();                                           // the queued eviction write runs now
    expect(textOf(snaps.get(k(a)))).toBe("v1\nv2\n");
  });
});

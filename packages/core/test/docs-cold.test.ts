// SPEC 4.3 item 3 (ADR-04): a checkpoint (allSnapshots) on a capped device never hydrates cold docs. A cold doc with
// pending remote updates is merged in a temporary LoroDoc that is freed after export; the hot set is untouched.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { DocSet, type DocStoreIO } from "../src/doc/docs.js";

const memIO = (): DocStoreIO => {
  const snaps = new Map<string, Uint8Array>(), pends = new Map<string, Uint8Array[]>();
  return {
    async getSnap(k) { return snaps.get(k) ?? null; }, async putSnap(k, v) { snaps.set(k, v); },
    async getPend(k) { return pends.get(k) ?? null; }, async putPend(k, v) { pends.set(k, v); }, async delPend(k) { pends.delete(k); },
  };
};
const idOf = (i: number) => { const b = new Uint8Array(16); b[0] = 1; b[15] = i; return b; };

describe("DocSet.allSnapshots on cold docs", () => {
  it("50 cold docs (pending in memory, pending spilled, snapshot plus pending): 0 hydrations, hot set unchanged, exact text", async () => {
    const ds = new DocSet(7n, { localUpdate() {}, changed() {} });
    ds.io = memIO(); ds.cap = 3;
    const want = new Map<number, string>();
    const remote = new Map<number, LoroDoc>();
    for (let i = 0; i < 50; i++) {
      const r = new LoroDoc(); r.setPeerId(BigInt(100 + i)); r.getText("body").insert(0, `doc ${i} first\n`); r.commit();
      remote.set(i, r); ds.importRemote(idOf(i), r.export({ mode: "update" })); want.set(i, `doc ${i} first\n`);
    }
    await ds.spill();                                           // pending lists now in the store, not in memory
    for (let i = 0; i < 50; i += 2) {                           // a second update while cold, kept in memory
      const r = remote.get(i)!; const v = r.oplogVersion(); r.getText("body").insert(0, "late "); r.commit();
      ds.importRemote(idOf(i), r.export({ mode: "update", from: v })); want.set(i, `late doc ${i} first\n`);
    }
    // three docs hydrated and edited, then the cap evicts as more are used
    for (const i of [1, 3, 5, 7]) { await ds.ensure(idOf(i)); ds.get(idOf(i)); }
    const hot0 = [...ds.docs.keys()].sort(); const hyd0 = ds.stats.hydrations;
    const snaps = await ds.allSnapshots();
    expect(ds.stats.hydrations).toBe(hyd0);
    expect([...ds.docs.keys()].sort()).toEqual(hot0);
    expect(ds.hotCount()).toBeLessThanOrEqual(3);
    expect(snaps.length).toBe(50);
    for (const [id, s] of snaps) { const d = new LoroDoc(); d.import(s); expect(d.getText("body").toString()).toBe(want.get(id[15]!)); d.free(); }
    // the cold docs still hydrate with every update afterwards
    await ds.ensure(idOf(0)); expect(ds.get(idOf(0)).getText("body").toString()).toBe(want.get(0));
  });
});

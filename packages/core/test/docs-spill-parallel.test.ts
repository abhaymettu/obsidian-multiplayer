// SPEC 4.3 item 4 (KILL-05): a spill of cold docs' pending updates keeps SPILL_PARALLEL store writes in flight. One
// write at a time (a Worker-to-UI round trip each) held 2,500 cold docs' updates in the JS heap for seconds after a
// cold mount. Each doc's own read-modify-write stays in order, and an update that lands mid-write is kept.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { DocSet, SPILL_PARALLEL, type DocStoreIO } from "../src/doc/docs.js";

const idOf = (i: number) => { const b = new Uint8Array(16); b[0] = 1; b[14] = i >> 8; b[15] = i & 255; return b; };
const slowIO = (onPut?: (k: string) => void) => {
  const pends = new Map<string, Uint8Array[]>(), puts = new Map<string, number>();
  let inflight = 0, maxInflight = 0;
  const io: DocStoreIO = {
    async getSnap() { return null; }, async putSnap() {},
    async getPend(k) { return pends.get(k) ?? null; }, async delPend(k) { pends.delete(k); },
    async putPend(k, v) {
      inflight++; maxInflight = Math.max(maxInflight, inflight); puts.set(k, (puts.get(k) ?? 0) + 1);
      onPut?.(k);
      await new Promise((r) => setTimeout(r, 2));
      pends.set(k, v); inflight--;
    },
  };
  return { io, pends, puts, max: () => maxInflight };
};

describe("DocSet.spill", () => {
  it("200 cold docs: up to SPILL_PARALLEL writes in flight, one write per doc, every update kept", async () => {
    const ds = new DocSet(7n, { localUpdate() {}, changed() {} });
    const remote = new Map<number, LoroDoc>();
    let late = -1;
    const s = slowIO((k) => {                                    // an update for doc 0 arrives while its write is in flight
      if (late !== -1 || k !== Buffer.from(idOf(0)).toString("hex")) return;
      const r = remote.get(0)!; const v = r.oplogVersion(); r.getText("body").insert(0, "late "); r.commit();
      ds.importRemote(idOf(0), r.export({ mode: "update", from: v })); late = 0;
    });
    ds.io = s.io; ds.cap = 3;
    for (let i = 0; i < 200; i++) {
      const r = new LoroDoc(); r.setPeerId(BigInt(100 + i)); r.getText("body").insert(0, `doc ${i}\n`); r.commit();
      remote.set(i, r); ds.importRemote(idOf(i), r.export({ mode: "update" }));
    }
    await ds.spill();
    expect(s.max()).toBeGreaterThan(1);
    expect(s.max()).toBeLessThanOrEqual(SPILL_PARALLEL);
    expect(s.puts.size).toBe(200);
    expect([...s.puts.values()].every((n) => n === 1)).toBe(true);
    expect(late).toBe(0);
    for (const i of [0, 1, 199]) { await ds.ensure(idOf(i)); expect(ds.get(idOf(i)).getText("body").toString()).toBe(i === 0 ? "late doc 0\n" : `doc ${i}\n`); }
  });
});

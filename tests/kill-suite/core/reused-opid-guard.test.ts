// loro#793 round 3: the reused-OpId guard on the paths the round-2 tests did not reach. A cloned self peer gets no
// exemption (C20), an honest overlap whose causal base spans other peers is accepted (C22), and two entries of one
// catch-up batch that reuse an OpId with different content never reach importBatch together (U1).
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { DocSet } from "../../../packages/core/src/doc/docs.js";
import { guardReusedOpIds } from "../../../packages/core/src/doc/inspect.js";
import { zeros } from "../../../packages/core/src/util/bytes.js";

function docId(n: number): Uint8Array { const b = zeros(16); b[15] = n; return b; }
const mkDocs = () => new DocSet(11n, { localUpdate() {}, changed() {}, mintPeer: (old) => old + 1000n });
function writer(peer: bigint, text: string): LoroDoc { const d = new LoroDoc(); d.setPeerId(peer); d.getText("body").insert(0, text); d.commit(); return d; }

describe("reused OpId guard, round 3", () => {
  it("a cloned self peer with other content at held counters is rejected, not exempted (C20)", () => {
    const docs = mkDocs(), id = docId(1), doc = docs.get(id);
    doc.getText("body").insert(0, "aaa"); doc.commit();
    const clone = writer(11n, "bbbccc");
    expect(() => docs.importRemote(id, clone.export({ mode: "update" }), false)).toThrow(/reused OpId/);
    expect(docs.get(id).getText("body").toString()).toBe("aaa");
    clone.free();
  });

  // design-gate U2 (0.2): an entry replayed after a restart (seq at or below the stored HWM, own = true) skips only the
  // peer-id collision check (crash-durability: our acked ops come back without an alert). The HWM is saved per batch
  // and docs on a 1 s debounce, so a replay can meet a doc that moved on at the same counters: it is refused too.
  it("a replayed entry with other content at held counters is rejected by the guard, hot and batched (U2)", () => {
    const docs = mkDocs(), id = docId(9), doc = docs.get(id);
    doc.getText("body").insert(0, "aaa"); doc.commit();
    const old = writer(11n, "bbbccc").export({ mode: "update" });
    expect(() => docs.importRemote(id, old, true)).toThrow(/reused OpId/);
    expect(() => docs.importRemoteBatch(id, [{ update: old, own: true }])).toThrow(/reused OpId/);
    expect(docs.get(id).getText("body").toString()).toBe("aaa");
    const same = docs.get(id).export({ mode: "update" });
    docs.importRemote(id, same, true);   // our own acked ops coming back unchanged still import
    expect(docs.get(id).getText("body").toString()).toBe("aaa");
  });

  it("a cloned self peer that shares the held prefix and only appends is accepted", () => {
    const docs = mkDocs(), id = docId(2), doc = docs.get(id);
    doc.getText("body").insert(0, "aaa"); doc.commit();
    const clone = new LoroDoc(); clone.import(doc.export({ mode: "update" })); clone.setPeerId(11n);
    clone.getText("body").insert(3, "ccc"); clone.commit();
    docs.importRemote(id, clone.export({ mode: "update" }), false);
    expect(docs.get(id).getText("body").toString()).toBe("aaaccc");
    clone.free();
  });

  it("an honest partial overlap whose ops depend on another peer is accepted (C22)", () => {
    const a = writer(1n, "hello");
    const b = new LoroDoc(); b.setPeerId(2n); b.import(a.export({ mode: "update" }));
    b.getText("body").insert(5, "abcdef"); b.commit();
    const target = new LoroDoc(); target.import(b.export({ mode: "update" }));
    b.getText("body").insert(11, "ghi"); b.commit();
    const from = a.oplogVersion();   // peer 1 complete, peer 2 at 0: the update re-carries peer 2 [0,6) and adds [6,9)
    const u = b.export({ mode: "update", from });
    expect(guardReusedOpIds(target, u)).toBeNull();
    a.free(); b.free(); target.free();
  });

  it("an honest overlap still rejects other content at the same counters with a cross-peer base", () => {
    const a = writer(1n, "hello");
    const b = new LoroDoc(); b.setPeerId(2n); b.import(a.export({ mode: "update" }));
    b.getText("body").insert(5, "abcdef"); b.commit();
    const target = new LoroDoc(); target.import(b.export({ mode: "update" }));
    const evil = new LoroDoc(); evil.setPeerId(2n); evil.import(a.export({ mode: "update" }));
    evil.getText("body").insert(0, "XXXXXXXXX"); evil.commit();
    expect(guardReusedOpIds(target, evil.export({ mode: "update", from: a.oplogVersion() }))).toMatch(/reused OpId/);
    a.free(); b.free(); target.free(); evil.free();
  });

  it("two batch entries reusing one OpId with different content never import together (U1)", () => {
    const docs = mkDocs(), id = docId(3); docs.get(id);
    const x = writer(5n, "aaa"), y = writer(5n, "bbb");
    expect(() => docs.importRemoteBatch(id, [{ update: x.export({ mode: "update" }), own: false }, { update: y.export({ mode: "update" }), own: false }])).toThrow();
    expect(docs.get(id).getText("body").length).toBe(0);
    // the caller's one-by-one retry imports the first and refuses the second
    docs.importRemote(id, x.export({ mode: "update" }), false);
    expect(() => docs.importRemote(id, y.export({ mode: "update" }), false)).toThrow(/reused OpId/);
    expect(docs.get(id).getText("body").toString()).toBe("aaa");
    x.free(); y.free();
  });

  // KILL-05 on CI (0.2.0): Loro groups one peer's consecutive ops into changes by how they arrived, so a device that took
  // a history as live per-commit updates and a full update of that same history split it into different changes. The
  // overlap holds the same operations; comparing per change called it a reused OpId and quarantined the note.
  it("an honest overlap whose ops sit in other change boundaries is accepted", () => {
    const a = new LoroDoc(); a.setPeerId(1n);
    const parts: Uint8Array[] = [];
    for (let i = 0; i < 3000; i++) { const v = a.oplogVersion(); const t = a.getText("body"); t.insert((i * 31) % (t.length + 1), "ab" + (i % 10)); a.commit(); parts.push(a.export({ mode: "update", from: v })); }
    for (let r = 0; r < 40; r++) for (let i = 0; i < 6; i++) {                     // backspace runs, then forward-delete runs
      const v = a.oplogVersion(), t = a.getText("body"), at = 100 + r * 97;
      if (r % 2) t.delete(at - i, 1); else t.delete(at, 1);
      a.commit(); parts.push(a.export({ mode: "update", from: v }));
    }
    const live = new LoroDoc(); for (const p of parts) live.import(p);
    const batched = new LoroDoc(); for (let i = 0; i < parts.length; i += 7) batched.importBatch(parts.slice(i, i + 7));
    a.getText("body").insert(0, "next"); a.commit();
    const full = a.export({ mode: "update" });
    expect(guardReusedOpIds(live, full)).toBeNull();
    expect(guardReusedOpIds(batched, full)).toBeNull();
    // negative control: the same history with one op changed at a held counter is still refused
    const forged = new LoroDoc(); forged.setPeerId(1n);
    for (let i = 0; i < 3000; i++) { const t = forged.getText("body"); t.insert((i * 31) % (t.length + 1), (i === 1500 ? "zz" : "ab") + (i % 10)); forged.commit(); }
    expect(guardReusedOpIds(live, forged.export({ mode: "update" }))).toMatch(/reused OpId on peer 1/);
    for (const d of [a, live, batched, forged]) d.free();
  });
  // design-gate C21 (0.2.1): a cold doc queues remote updates unchecked (it has no state to check them against); the
  // guard runs at hydration. An update reusing an OpId with other content is dropped there and reported (the hot path
  // quarantines its op), instead of throwing out of get() with the LoroDoc unfreed and the update kept in the queue,
  // which failed every later read, bind, agent edit and checkpoint of the note.
  it("a cold doc's queued update that reuses an OpId is dropped at hydration and reported, not left to brick the doc (C21)", async () => {
    const rejected: Array<[string | null, string]> = [];
    const docs = new DocSet(11n, { localUpdate() {}, changed() {}, mintPeer: (old) => old + 1000n, rejectRemote: (_id, oh, why) => { rejected.push([oh, why]); } });
    const snap = new Map<string, Uint8Array>(), pend = new Map<string, Uint8Array[]>();
    docs.io = { async getSnap(k) { return snap.get(k) ?? null; }, async putSnap(k, v) { snap.set(k, v); }, async getPend(k) { return pend.get(k) ?? null; }, async putPend(k, v) { pend.set(k, v); }, async delPend(k) { pend.delete(k); } };
    const id = docId(4), x = writer(5n, "aaa"), y = writer(5n, "bbb");
    const ohX = "aa".repeat(32), ohY = "bb".repeat(32);
    docs.importRemote(id, x.export({ mode: "update" }), false, ohX);
    docs.importRemote(id, y.export({ mode: "update" }), false, ohY);
    expect(docs.isHot(id)).toBe(false);
    await docs.ensure(id);
    expect(docs.get(id).getText("body").toString()).toBe("aaa");
    expect(rejected).toEqual([[ohY, expect.stringMatching(/reused OpId/)]]);
    expect(docs.get(id).getText("body").toString()).toBe("aaa");   // the next read works too
    expect((await docs.allSnapshots()).length).toBe(1);
    x.free(); y.free();
  });
});

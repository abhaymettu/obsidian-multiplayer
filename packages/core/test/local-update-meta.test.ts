// perf-op: the counter span of a local update is handed to localUpdate (from Loro's pre-commit change meta), so the
// room's OP_ACK path does not decode the update blob again for every keystroke. The span must equal what
// decodeImportBlobMeta reads from the same bytes, for every kind of local commit.
import { describe, expect, it } from "vitest";
import { LoroDoc, decodeImportBlobMeta } from "loro-crdt";
import { DocSet, type LocalUpdateMeta } from "../src/doc/docs.js";

describe("local update meta", () => {
  it("equals the decoded partial version vectors for keystrokes, deletes, map sets, peer switches and after an import", () => {
    const seen: Array<{ u: Uint8Array; m: LocalUpdateMeta | undefined }> = [];
    const set = new DocSet(7n, { localUpdate: (_id, u, m) => { seen.push({ u, m }); }, changed: () => {} });
    const id = new Uint8Array(16).fill(5);
    const doc = set.get(id);
    const t = doc.getText("body"), fm = doc.getMap("fm");
    t.insert(0, "lorem ipsum\n".repeat(200)); doc.commit();
    for (let i = 0; i < 120; i++) {
      t.insert(10 + i, "x"); if (i % 7 === 0) t.delete(3, 2); if (i % 11 === 0) fm.set(`k${i}`, i);
      doc.commit();
      if (i % 40 === 0) { doc.setPeerId(BigInt(900 + i)); t.insert(0, "a"); doc.commit({ message: "agent" }); doc.setPeerId(7n); }
    }
    const r = new LoroDoc(); r.setPeerId(9n); r.import(doc.export({ mode: "snapshot" })); r.getText("body").insert(0, "R"); r.commit();
    set.importRemote(id, r.export({ mode: "update", from: doc.oplogVersion() }));
    t.insert(0, "L"); doc.commit();
    expect(seen.length).toBeGreaterThan(120);
    for (const { u, m } of seen) {
      expect(m).toBeDefined();
      const d = decodeImportBlobMeta(u, false);
      expect([...m!.start]).toEqual([...(d.partialStartVersionVector.toJSON() as Map<string, number>)]);
      expect([...m!.end]).toEqual([...(d.partialEndVersionVector.toJSON() as Map<string, number>)]);
    }
    set.free();
  });
  it("an update imported locally (fork ingest) carries no meta: the ack path decodes it", () => {
    const seen: Array<LocalUpdateMeta | undefined> = [];
    const set = new DocSet(7n, { localUpdate: (_id, _u, m) => { seen.push(m); }, changed: () => {} });
    const id = new Uint8Array(16).fill(6);
    const doc = set.get(id); doc.getText("body").insert(0, "a"); doc.commit();
    const f = doc.fork(); f.setPeerId(7n); f.getText("body").insert(1, "b"); f.commit();
    set.importLocal(id, f.export({ mode: "update", from: doc.oplogVersion() }));
    expect(seen.length).toBe(2); expect(seen[0]).toBeDefined(); expect(seen[1]).toBeUndefined();
    set.free();
  });
});

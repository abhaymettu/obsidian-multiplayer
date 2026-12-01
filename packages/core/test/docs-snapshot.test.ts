// SPEC 4.3 item 5: a checkpoint snapshot is imported under the 300 ms decode watchdog. Loro builds a full-state change
// event when a snapshot lands in a subscribed doc (2,550-node index: ~16 ms bare, 520 to 740 ms subscribed), so a
// 2,500-file folder mount tripped the watchdog on every try. DocSet.importSnapshot imports unsubscribed and sends one
// change notice after the import has returned.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { DocSet, INDEX_DOC_ID } from "../src/doc/docs.js";

function bigIndex(n: number) {
  const d = new LoroDoc(); d.setPeerId(1n);
  const t = d.getTree("tree"); const root = t.createNode(); root.data.set("name", "big"); root.data.set("kind", "folder");
  for (let i = 0; i < n; i++) { const c = root.createNode(); c.data.set("name", `n${i}.md`); c.data.set("kind", "file"); c.data.set("doc", "x".repeat(32)); }
  d.commit();
  return d.export({ mode: "snapshot" });
}

describe("checkpoint snapshot into a hot subscribed doc", () => {
  it("2,550-node index: import well under the 300 ms watchdog, one change notice after it returns, full tree", async () => {
    const snap = bigIndex(2550);
    const seen: string[] = [];
    const ds = new DocSet(7n, { localUpdate() {}, changed(_id, by) { seen.push(by); } });
    ds.get(INDEX_DOC_ID);                                     // hot and subscribed, as after mountShare
    const t0 = performance.now();
    ds.importSnapshot(INDEX_DOC_ID, snap);
    const ms = performance.now() - t0;
    expect(seen).toEqual([]);                                 // nothing ran inside the watched import
    await Promise.resolve();
    expect(seen).toEqual(["import"]);
    expect(ms, `import took ${ms.toFixed(1)} ms`).toBeLessThan(150);
    expect(ds.get(INDEX_DOC_ID).getTree("tree").getNodes().length).toBe(2551);
    // still subscribed afterwards: a later remote update notifies as usual
    const r = new LoroDoc(); r.setPeerId(9n); r.import(snap); r.getTree("tree").roots()[0]!.data.set("name", "renamed"); r.commit();
    ds.importRemote(INDEX_DOC_ID, r.export({ mode: "update", from: ds.get(INDEX_DOC_ID).oplogVersion() }));
    await Promise.resolve();
    expect(seen).toEqual(["import", "import"]);
  });

  it("frees the replaced LoroDoc (design-gate reader 15: no WASM leak per checkpoint import)", () => {
    const ds = new DocSet(7n, { localUpdate() {}, changed() {} });
    const old = ds.get(INDEX_DOC_ID);
    ds.importSnapshot(INDEX_DOC_ID, bigIndex(3));
    expect(ds.get(INDEX_DOC_ID)).not.toBe(old);
    expect(() => old.toJSON()).toThrow();
    expect(ds.get(INDEX_DOC_ID).getTree("tree").getNodes().length).toBe(4);
  });
});

// SPEC 4.3 item 5: the decode watchdog times every remote import, and V8 compiles a WASM function on its first call.
// Without this, the first import of each kind in a fresh Worker pays Loro's compile inside the watched window
// (21 ms idle, 180 ms on a loaded machine, past 300 ms on a starved CI runner: an honest op quarantined). Once
// compiled, an op into a just-loaded 50,000-edit note takes 0.35 ms. The Worker runs this once at init, before any
// watched import: every remote-import code path on throwaway docs (subscribed, with an UndoManager, a concurrent
// merge, a batch, a snapshot, the loro#793 guard on an overlap). Nothing here touches a share.
import { LoroDoc, UndoManager, decodeImportBlobMeta } from "loro-crdt";
import { guardReusedOpIds } from "./inspect.js";

export function warmLoro(): void {
  const a = new LoroDoc(), b = new LoroDoc(), c = new LoroDoc();
  a.setPeerId(1n); b.setPeerId(2n); c.setPeerId(3n);
  const undo = new UndoManager(b, {});
  const unsub = b.subscribe(() => {});
  try {
    const t = a.getText("body"), fm = a.getMap("fm"), tree = a.getTree("tree"), list = a.getList("lines");
    for (let i = 0; i < 48; i++) { t.insert(t.length ? (i * 7) % t.length : 0, "warm "); if (i % 8 === 7) a.commit(); }
    t.delete(2, 9); fm.set("k", "v"); fm.set("n", 1); fm.delete("k"); list.insert(0, "x"); list.delete(0, 1);
    const n1 = tree.createNode(); n1.data.set("name", "f"); const n2 = n1.createNode(); n2.data.set("name", "n"); n2.move(undefined); tree.delete(n1.id);
    a.commit();
    const full = a.export({ mode: "update" });
    decodeImportBlobMeta(full, false);
    b.import(full);                                                     // a remote import into a watched, bound doc
    const v = a.oplogVersion();
    b.getText("body").insert(0, "local "); b.getMap("fm").set("b", 2); b.commit();
    t.insert(3, "remote "); t.delete(0, 2); fm.set("a", 3); a.commit();
    const tail = a.export({ mode: "update", from: v });
    guardReusedOpIds(b, tail);
    b.import(tail);                                                     // a concurrent merge
    guardReusedOpIds(b, tail);                                          // redelivery: the overlap fast path
    const vb = b.oplogVersion();
    t.insert(1, "batch "); a.commit(); const u1 = a.export({ mode: "update", from: v });
    fm.set("c", 4); a.commit(); const u2 = a.export({ mode: "update", from: v });
    b.importBatch([u1, u2]);
    b.export({ mode: "update", from: vb });
    b.exportJsonInIdSpan({ peer: "1", counter: 0, length: 4 });
    const snap = b.export({ mode: "snapshot" });
    c.import(snap); c.import(a.export({ mode: "update" }));            // hydration: a snapshot, then a pending update
    c.getText("body").toString(); c.frontiers(); c.oplogVersion().toJSON();
    undo.canUndo();
  } finally { unsub(); undo.free(); a.free(); b.free(); c.free(); }
}

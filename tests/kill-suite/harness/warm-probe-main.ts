// A fresh process that times its first remote imports (SPEC 4.3 item 5 warm-up test): argument `warm` runs the
// Worker's warmLoro first. A process, not a worker thread: V8 shares compiled WASM code between the isolates of one
// process while any of them holds the module, so a thread beside the test's own Loro would start warm. The workload is the engine's watched kinds: a bound note (subscribed, UndoManager) taking
// typing and a concurrent merge, a subscribed folder index taking tree ops, a batch, and a hydration.
import { LoroDoc, UndoManager } from "loro-crdt";
import { warmLoro } from "../../../packages/core/src/doc/warm.js";

const w = { warm: process.argv[2] === "warm" };
const t0 = performance.now();
if (w.warm) warmLoro();
const warmMs = performance.now() - t0;
// sources, built before timing starts
const src = new LoroDoc(); src.setPeerId(11n);
const st = src.getText("body");
for (let i = 0; i < 2000; i++) { st.insert(st.length ? (i * 31) % st.length : 0, "ab"); if (i % 20 === 19) { st.delete(0, 3); src.commit(); } }
src.commit();
const idx = new LoroDoc(); idx.setPeerId(12n);
const tr = idx.getTree("tree"); for (let i = 0; i < 50; i++) { const n = tr.createNode(); n.data.set("name", `n${i}`); n.data.set("kind", "file"); } idx.commit();
const snap = src.export({ mode: "snapshot" }), idxSnap = idx.export({ mode: "snapshot" });
const v = src.oplogVersion(); st.insert(5, "remote words"); st.delete(40, 6); src.commit(); const live = src.export({ mode: "update", from: v });
const v2 = src.oplogVersion(); st.insert(9, "x"); src.commit(); const b1 = src.export({ mode: "update", from: v2 }); st.insert(10, "y"); src.commit(); const b2 = src.export({ mode: "update", from: v2 });
const vi = idx.oplogVersion(); const nn = tr.createNode(); nn.data.set("name", "new"); tr.roots()[0]!.move(nn); idx.commit(); const treeOp = idx.export({ mode: "update", from: vi });

const out: Record<string, number> = { warmMs };
const time = (k: string, f: () => void) => { const a = performance.now(); f(); out[k] = performance.now() - a; };
const note = new LoroDoc(); note.setPeerId(21n); note.import(snap);
const undo = new UndoManager(note, {}); note.subscribe(() => {});
note.getText("body").insert(0, "local "); note.commit();
time("merge", () => note.import(live));
time("batch", () => note.importBatch([b1, b2]));
const folder = new LoroDoc(); folder.setPeerId(22n); folder.import(idxSnap); folder.subscribe(() => {});
time("tree", () => folder.import(treeOp));
time("hydrate", () => { const d = new LoroDoc(); d.import(snap); d.import(live); d.free(); });
undo.free();
process.stdout.write(JSON.stringify(out));

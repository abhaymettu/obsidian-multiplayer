// A real engine Worker thread (SPEC 4.3): serveEngine over parentPort. Test fault: workerData.hangMarker makes any
// LoroDoc.import (or importBatch holding an update) whose bytes contain the marker spin forever, as a decoder stuck
// in a bomb would.
import { parentPort, workerData } from "node:worker_threads";
// the test-only WASM probe first: it must see loro-crdt instantiate (SPEC 4.3 item 4)
import "./wasm-probe-node.js";
import { serveEngine } from "@obsidian-mp/core/worker";
import { LoroDoc } from "loro-crdt";

const marker: string | undefined = (workerData as { hangMarker?: string } | undefined)?.hangMarker;
if (marker) {
  const m = new TextEncoder().encode(marker);
  const has = (b: Uint8Array) => { outer: for (let i = 0; i + m.length <= b.length; i++) { for (let j = 0; j < m.length; j++) if (b[i + j] !== m[j]) continue outer; return true; } return false; };
  const orig = LoroDoc.prototype.import;
  LoroDoc.prototype.import = function (this: LoroDoc, bytes: Uint8Array) {
    if (has(bytes)) { for (;;) { /* stuck decode */ } }
    return orig.call(this, bytes);
  } as typeof orig;
  const origBatch = LoroDoc.prototype.importBatch;
  LoroDoc.prototype.importBatch = function (this: LoroDoc, list: Uint8Array[]) {
    if (list.some(has)) { for (;;) { /* stuck decode inside a catch-up batch */ } }
    return origBatch.call(this, list);
  } as typeof origBatch;
}
const port = parentPort!;
// test probe: this isolate's JS heap after a full GC (KILL-05 metadata heap); the engine's rpc ignores the event
import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
port.on("message", (m: { k?: string; m?: string }) => { if (m && m.k === "e" && m.m === "__heap") { gc(); gc(); port.postMessage({ k: "e", m: "__heapR", a: [getHeapStatistics().used_heap_size] }); } });
serveEngine({ post: (msg) => port.postMessage(msg), onMessage: (cb) => { port.on("message", cb); } });

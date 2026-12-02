// Spawns the engine Worker as a real node:worker_threads thread (the plugin uses `new Worker(blobUrl)` instead).
import { Worker } from "node:worker_threads";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import type { WorkerHandle } from "@obsidian-mp/core/worker";

let bundled: string | null = null;
/** The Worker body as one CommonJS file, as the plugin ships its Worker (one bundled script): no TypeScript loader in
 *  the isolate. Node's type stripper (amaro, a 3.7 MB source) loaded in each .ts Worker and was freed at no fixed time,
 *  so KILL-05's heap baseline held it in some runs and not others, which hid up to 3.6 MiB of the mount's growth.
 *  CommonJS keeps evaluation order: the WASM probe wraps WebAssembly before loro-crdt (external) instantiates. */
function bundle(): string {
  if (bundled) return bundled;
  const out = fileURLToPath(new URL("./.bundle/node-worker.cjs", import.meta.url));
  buildSync({ entryPoints: [fileURLToPath(new URL("./node-worker-main.ts", import.meta.url))], bundle: true, format: "cjs", platform: "node", target: "node22", external: ["loro-crdt"], outfile: out, logLevel: "error" });
  return (bundled = out);
}

/** `bundled`: run the Worker from the bundled script (memory measurements).
 *  `hangGens`: only the first N Worker generations get the hang marker (a stall that a fresh Worker does not repeat).
 *  `trapMarker`: an import holding it throws WebAssembly.RuntimeError, as a trap in the decoder would (`trapGens`: only
 *  in the first N generations). */
export function nodeWorkerSpawner(o: { bundled?: boolean; hangMarker?: string; hangGens?: number; trapMarker?: string; trapGens?: number } = {}) {
  const threads: Worker[] = [];
  const errors: unknown[] = [];
  let heapWait: Array<(v: number) => void> = [];
  let snapWait: Array<() => void> = [];
  /** per-space used bytes of the last heap() reading (new_space, old_space, code_space, ...) */
  let spaces: Record<string, number> = {};
  const spawn = (): WorkerHandle => {
    const w = new Worker(o.bundled ? bundle() : new URL("./node-worker.mjs", import.meta.url), { workerData: { hangMarker: o.hangGens === undefined || threads.length < o.hangGens ? o.hangMarker : undefined, trapMarker: o.trapGens === undefined || threads.length < o.trapGens ? o.trapMarker : undefined } });
    threads.push(w);
    w.on("error", (e) => { errors.push(e); });
    w.on("message", (m: { m?: string; a?: number[]; s?: Record<string, number> }) => {
      if (m && m.m === "__heapR") { spaces = m.s ?? {}; const ws = heapWait; heapWait = []; for (const f of ws) f(m.a![0]!); }
      if (m && m.m === "__snapR") { const ws = snapWait; snapWait = []; for (const f of ws) f(); }
    });
    return { post: (m) => w.postMessage(m), onMessage: (cb) => { w.on("message", cb); }, terminate: () => { void w.terminate(); } };
  };
  /** JS heap bytes of the newest Worker thread after a full GC */
  const heap = () => new Promise<number>((r) => { heapWait.push(r); threads[threads.length - 1]!.postMessage({ k: "e", m: "__heap", a: [] }); });
  /** writes a heap snapshot of the newest Worker thread to `path` (after a full GC) */
  const snapshot = (path: string) => new Promise<void>((r) => { snapWait.push(r); threads[threads.length - 1]!.postMessage({ k: "e", m: "__snap", a: [path] }); });
  return { spawn, threads, errors, spawned: () => threads.length, heap, spaces: () => spaces, snapshot };
}

// Spawns the engine Worker as a real node:worker_threads thread (the plugin uses `new Worker(blobUrl)` instead).
import { Worker } from "node:worker_threads";
import type { WorkerHandle } from "@obsidian-mp/core/worker";

export function nodeWorkerSpawner(o: { hangMarker?: string } = {}) {
  const threads: Worker[] = [];
  const errors: unknown[] = [];
  let heapWait: Array<(v: number) => void> = [];
  const spawn = (): WorkerHandle => {
    const w = new Worker(new URL("./node-worker.mjs", import.meta.url), { workerData: { hangMarker: o.hangMarker } });
    threads.push(w);
    w.on("error", (e) => { errors.push(e); });
    w.on("message", (m: { m?: string; a?: number[] }) => { if (m && m.m === "__heapR") { const ws = heapWait; heapWait = []; for (const f of ws) f(m.a![0]!); } });
    return { post: (m) => w.postMessage(m), onMessage: (cb) => { w.on("message", cb); }, terminate: () => { void w.terminate(); } };
  };
  /** JS heap bytes of the newest Worker thread after a full GC */
  const heap = () => new Promise<number>((r) => { heapWait.push(r); threads[threads.length - 1]!.postMessage({ k: "e", m: "__heap", a: [] }); });
  return { spawn, threads, errors, spawned: () => threads.length, heap };
}

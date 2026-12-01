// The plugin's engine (SPEC 4.3): createWorkerEngine on the UI thread, serveEngine in a Worker started from a Blob
// URL of the bundled engine-worker-main.ts. The Worker starts on the first share use, never in onload (SPEC 8).
import type { Engine, EngineOptions } from "./api";
import { createWorkerEngine } from "../../core/src/worker/client";
import workerSource from "obmp:engine-worker";

let url: string | null = null;

export function spawnEngineWorker() {
  url ??= URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
  const w = new Worker(url, { name: "obsidian-multiplayer engine" });
  return {
    post: (m: unknown) => w.postMessage(m),
    onMessage: (cb: (m: unknown) => void) => w.addEventListener("message", (e) => cb(e.data)),
    terminate: () => w.terminate(),
  };
}

export function createEngine(o: EngineOptions): Engine {
  return createWorkerEngine({ ...o, spawn: spawnEngineWorker });
}

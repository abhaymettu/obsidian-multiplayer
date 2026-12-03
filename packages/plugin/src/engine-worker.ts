// The plugin's engine (SPEC 4.3): compressed worker and WASM payloads inflate on first spawn, never in onload.
import type { Engine, EngineOptions } from "./api";
import { createWorkerEngine } from "../../core/src/worker/client";
import type { WorkerHandle } from "../../core/src/worker/rpc";
import payload from "obmp:engine-payload";
import { inflatePart, type PackedPart } from "./payload-codec";

type Inflate = (p: PackedPart) => Promise<Uint8Array>;

function spawnEngineWorker(inflate: Inflate = inflatePart): WorkerHandle {
  let dead = false;
  let worker: Worker | null = null;
  let failure: string | null = null;
  const queue: unknown[] = [];
  const listeners: Array<(m: unknown) => void> = [];
  const errorCbs: Array<(reason: string) => void> = [];
  // P1-10: any way the Worker dies or never starts reaches the engine client once, with a reason
  const fail = (reason: string) => {
    if (dead || failure !== null) return;
    failure = reason; console.error("[obsidian-multiplayer] engine worker failed:", reason);
    for (const cb of errorCbs.splice(0)) cb(reason);
  };
  void (async () => {
    const [js, wasm] = await Promise.all([inflate(payload.worker), inflate(payload.wasm)]);
    if (dead) return;
    const url = URL.createObjectURL(new Blob([js as unknown as BlobPart], { type: "text/javascript" }));
    const w = new Worker(url, { name: "obsidian-multiplayer engine" });
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    if (dead) { w.terminate(); return; }
    worker = w;
    w.addEventListener("message", (e) => { for (const cb of listeners) cb(e.data); });
    w.addEventListener("error", (e) => { e.preventDefault(); fail(`worker error: ${e.message || "unknown"}`); });
    w.addEventListener("messageerror", () => fail("worker message could not be read"));
    w.postMessage({ t: "wasm", bytes: wasm }, [wasm.buffer]);
    for (const m of queue.splice(0)) w.postMessage(m);
  })().catch((e: unknown) => fail(`engine payload failed: ${(e as Error)?.message ?? String(e)}`));
  return {
    post: (m: unknown) => { if (!dead) { if (worker) worker.postMessage(m); else queue.push(m); } },
    onMessage: (cb: (m: unknown) => void) => { listeners.push(cb); },
    onError: (cb: (reason: string) => void) => { if (failure !== null) cb(failure); else errorCbs.push(cb); },
    terminate: () => { dead = true; worker?.terminate(); queue.length = 0; errorCbs.length = 0; },
  };
}

export interface EngineHooks { spawn?: () => WorkerHandle; inflate?: Inflate }
export function createEngine(o: EngineOptions, hooks: EngineHooks = {}): Engine {
  return createWorkerEngine({ ...o, spawn: hooks.spawn ?? (() => spawnEngineWorker(hooks.inflate)) });
}
export { spawnEngineWorker };

// Engine Worker (SPEC 4.3): serveEngine runs inside the Worker, createWorkerEngine on the UI thread.
export { serveEngine, applyTD, diffTD, mapPos, type WorkerLocal, type WorkerInit, type ShareSnap } from "./host.js";
export { createWorkerEngine, DECODE_WATCHDOG_MS, RECYCLE_BYTES, type WorkerEngine, type WorkerEngineOptions } from "./client.js";
export { Rpc, memWorker, type Endpoint, type WorkerHandle } from "./rpc.js";
export { setWasmMemory, wasmMemoryBytes } from "./wasm-probe.js";

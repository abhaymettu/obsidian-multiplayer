// Passive holder for Loro's WASM linear memory. The worker bootstrap records the memory returned by initSync here;
// production code never patches WebAssembly constructors.
let mem: WebAssembly.Memory | null = null;

export function setWasmMemory(m: WebAssembly.Memory | null): void { mem = m; }
/** Bytes of Loro's WASM linear memory, or null before the WASM module initializes. */
export function wasmMemoryBytes(): number | null { return mem ? mem.buffer.byteLength : null; }

// Engine Worker bootstrap: initialize Loro from the first transferred WASM bytes, then start the normal engine RPC.
import { initSync } from "loro-crdt/web";
import { serveEngine, setWasmMemory } from "@obsidian-mp/core/worker";

(BigInt.prototype as unknown as { toJSON(): string }).toJSON = function (this: bigint) {
  return this.toString();
};

const scope = self as unknown as { postMessage(m: unknown): void; addEventListener(t: "message", f: (e: MessageEvent) => void): void };
let booted = false;
scope.addEventListener("message", (e) => {
  const d = e.data as { t?: string; bytes?: Uint8Array } | null;
  if (booted || !d || d.t !== "wasm" || !(d.bytes instanceof Uint8Array)) return;
  booted = true;
  const wasm = initSync({ module: d.bytes }) as { memory?: WebAssembly.Memory };
  setWasmMemory(wasm.memory ?? null);
  serveEngine({ post: (m) => scope.postMessage(m), onMessage: (cb) => scope.addEventListener("message", (ev) => cb(ev.data)) });
});

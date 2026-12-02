// Build-time engine payload for the plugin bundle. Both byte strings are base64 deflate-raw; n is the inflated length.
import { deflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function packPayload(workerText, wasmBytes) {
  const pack = (bytes) => {
    const z = deflateRawSync(bytes, { level: 9 });
    return { z: z.toString("base64"), n: bytes.length };
  };
  return { worker: pack(Buffer.from(workerText, "utf8")), wasm: pack(wasmBytes) };
}

export function readWasm(fromCore) {
  return readFileSync(new URL("loro_wasm_bg.wasm", pathToFileURL(fromCore.resolve("loro-crdt/web"))));
}

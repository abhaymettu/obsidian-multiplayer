// Build-time engine payload for the plugin bundle. Both byte strings are base64 deflate-raw; n is the inflated length.
import { deflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function packPayload(workerText, wasmBytes) {
  const pack = (bytes) => {
    // memLevel 9: about 1.1 KB smaller on the WASM than the default 8, same raw-deflate stream for the inflater
    const z = deflateRawSync(bytes, { level: 9, memLevel: 9 });
    return { z: z.toString("base64"), n: bytes.length };
  };
  return { worker: pack(Buffer.from(workerText, "utf8")), wasm: pack(wasmBytes) };
}

export function readWasm(fromCore) {
  return readFileSync(new URL("loro_wasm_bg.wasm", pathToFileURL(fromCore.resolve("loro-crdt/web"))));
}

// Build-time engine payload for the plugin bundle. Both byte strings are base64 deflate-raw; n is the inflated length.
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import zopfli from "@gfx/zopfli";

export function packPayload(workerText, wasmBytes) {
  const pack = (bytes) => {
    // memLevel 9: about 1.1 KB smaller on the WASM than the default 8, same raw-deflate stream for the inflater
    const z = deflateRawSync(bytes, { level: 9, memLevel: 9 });
    return { z: z.toString("base64"), n: bytes.length };
  };
  return { worker: pack(Buffer.from(workerText, "utf8")), wasm: pack(wasmBytes) };
}

/** Production pack: the same raw-deflate format, from zopfli (about 4.5% smaller than zlib level 9 on the Loro WASM,
 *  about 86 KB of main.js). Slow (about a minute on the WASM), so each part is cached by the SHA-256 of its input; a
 *  part is used only if it inflates back to exactly its input, so the compressor and the cache cannot change content. */
export async function packPayloadSmallest(workerText, wasmBytes) {
  const pack = async (bytes) => {
    const z = await smallestDeflate(bytes);
    return { z: z.toString("base64"), n: bytes.length };
  };
  return { worker: await pack(Buffer.from(workerText, "utf8")), wasm: await pack(wasmBytes) };
}

const CACHE = new URL("./node_modules/.cache/obmp-zopfli/", import.meta.url);
async function smallestDeflate(bytes) {
  const file = new URL(createHash("sha256").update(bytes).digest("hex") + ".bin", CACHE);
  if (existsSync(file)) {
    const z = readFileSync(file);
    if (inflateRawSync(z).equals(bytes)) return z;
  }
  const z = Buffer.from(await new Promise((resolve, reject) => zopfli.deflate(bytes, { numiterations: 5 }, (e, out) => (e ? reject(e) : resolve(out)))));
  if (!inflateRawSync(z).equals(bytes)) throw new Error("zopfli output does not inflate to its input");
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(file, z);
  return z;
}

export function readWasm(fromCore) {
  return readFileSync(new URL("loro_wasm_bg.wasm", pathToFileURL(fromCore.resolve("loro-crdt/web"))));
}

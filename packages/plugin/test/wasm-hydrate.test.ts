import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { inflateRawSync } from "node:zlib";
import { packPayload, packPayloadSmallest, readWasm } from "../scripts-payload.mjs";
import { bytesFromBase64, inflatePart } from "../src/payload-codec.ts";
import { createEngine } from "../src/engine-worker.ts";

test("build payload round-trips byte-identically through native and forced fflate inflation", async () => {
  const req = createRequire(new URL("../../core/package.json", import.meta.url));
  const wasm = readWasm(req);
  const payload = packPayload("self.postMessage('worker')", wasm);
  for (const part of [payload.worker, payload.wasm]) {
    const packed = bytesFromBase64(part.z);
    assert.equal(Buffer.compare(inflateRawSync(packed), part.n === wasm.length ? wasm : Buffer.from("self.postMessage('worker')")), 0);
    const native = await inflatePart(part);
    assert.equal(native.length, part.n);
    const fallback = await inflatePart(part, true);
    assert.equal(Buffer.compare(Buffer.from(fallback), Buffer.from(native)), 0);
  }
  assert.equal(Buffer.compare(Buffer.from(await inflatePart(payload.wasm, true)), wasm), 0);
});

test("C55 C57 C58 the production (zopfli) payload inflates byte-identically through native and forced fflate inflation, and is smaller", async () => {
  const req = createRequire(new URL("../../core/package.json", import.meta.url));
  const slice = readWasm(req).subarray(0, 200_000);   // a WASM slice keeps zopfli to seconds; the format is the same
  const small = await packPayloadSmallest("self.postMessage('worker')", slice);
  const plain = packPayload("self.postMessage('worker')", slice);
  assert.ok(small.wasm.z.length < plain.wasm.z.length, `zopfli ${small.wasm.z.length} vs zlib ${plain.wasm.z.length}`);
  const native = await inflatePart(small.wasm);
  assert.equal(Buffer.compare(Buffer.from(native), slice), 0);
  assert.equal(Buffer.compare(Buffer.from(await inflatePart(small.wasm, true)), slice), 0);
  assert.equal(Buffer.from(await inflatePart(small.worker, true)).toString("utf8"), "self.postMessage('worker')");
});

test("an empty-share engine never spawns the worker or inflates either payload", () => {
  let spawns = 0, inflates = 0;
  createEngine({ shares: [], transport: null, keys: null, store: null, clock: null, random: null, platform: "desktop", relayUrl: "", deviceName: "x" } as never, {
    spawn: () => { spawns++; throw new Error("must not spawn"); },
    inflate: async (p) => { inflates++; return inflatePart(p, true); },
  });
  assert.equal(spawns, 0);
  assert.equal(inflates, 0);
});

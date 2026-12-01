// Stands in for "loro-crdt" in the guest build (vite.config.ts alias): Loro's web build, its WASM
// carried inside the bundle and compiled asynchronously before core runs. SPEC 9's connect-src names
// only the relay, so a separate .wasm file could not be fetched.
import init from "loro-web";
import b64 from "loro-web-wasm";

const bin = atob(b64);
const bytes = new Uint8Array(bin.length);
for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
await init({ module_or_path: bytes });
export * from "loro-web";

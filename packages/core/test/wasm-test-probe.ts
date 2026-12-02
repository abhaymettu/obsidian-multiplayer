// Test-only Loro memory probe. Production records memory explicitly in the worker bootstrap; node tests patch the
// constructors here before importing loro-crdt so the same memory metric is observable.
import { setWasmMemory } from "../src/worker/wasm-probe.js";
const note = (inst: WebAssembly.Instance | undefined) => {
  const m = inst?.exports?.memory;
  if (m instanceof WebAssembly.Memory) setWasmMemory(m);
};
const W = WebAssembly as unknown as Record<string, unknown>;
if (!W.__obmpTestProbe) {
  W.__obmpTestProbe = true;
  const Inst = WebAssembly.Instance;
  const Patched = function (this: unknown, mod: WebAssembly.Module, imp?: WebAssembly.Imports) { const i = new Inst(mod, imp); note(i); return i; } as unknown as typeof WebAssembly.Instance;
  Patched.prototype = Inst.prototype;
  W.Instance = Patched;
  const inst = WebAssembly.instantiate.bind(WebAssembly);
  W.instantiate = async (src: unknown, imp?: WebAssembly.Imports) => {
    const r = await (inst as (s: unknown, i?: WebAssembly.Imports) => Promise<unknown>)(src, imp);
    note((r as { instance?: WebAssembly.Instance }).instance ?? (r as WebAssembly.Instance));
    return r;
  };
}

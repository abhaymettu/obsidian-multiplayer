// Test-only Loro memory probe for the kill suite (Node main thread and the harness engine Worker). Production code
// patches no globals: the plugin worker hands initSync's memory to setWasmMemory. Under Node, loro-crdt instantiates
// its own module, so this file wraps the WebAssembly constructors, records the instance whose exports carry lorodoc_*,
// and passes its memory to the same holder core reads. Import it before anything that loads loro-crdt.
import { setWasmMemory } from "../../../packages/core/src/worker/wasm-probe.js";
const note = (inst: WebAssembly.Instance | undefined) => {
  const m = inst?.exports?.memory;
  if (m instanceof WebAssembly.Memory && inst && Object.keys(inst.exports).some((k) => k.startsWith("lorodoc_"))) setWasmMemory(m);
};
const W = WebAssembly as unknown as Record<string, unknown>;
if (!W.__obmpKillProbe) {
  W.__obmpKillProbe = true;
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

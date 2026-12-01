// Finds the Loro WASM instance's linear memory so the Worker can read memory.buffer.byteLength (SPEC 4.3 item 4).
// loro-crdt keeps its instance private; this module is imported before loro-crdt and records every instance whose
// exports carry a memory. In a bundle that inlines the WASM (main.js base64) the same constructors run.
let mem: WebAssembly.Memory | null = null;
const note = (inst: WebAssembly.Instance | undefined) => {
  const m = inst?.exports?.memory;
  if (m instanceof WebAssembly.Memory && inst && Object.keys(inst.exports).some((k) => k.startsWith("lorodoc_"))) mem = m;
};
const W = WebAssembly as unknown as Record<string, unknown>;
if (!W.__obmpProbe) {
  W.__obmpProbe = true;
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
  if (typeof WebAssembly.instantiateStreaming === "function") {
    const st = WebAssembly.instantiateStreaming.bind(WebAssembly);
    W.instantiateStreaming = async (src: Response | PromiseLike<Response>, imp?: WebAssembly.Imports) => { const r = await st(src, imp); note(r.instance); return r; };
  }
}
/** Bytes of Loro's WASM linear memory, or null when the instance was created before this probe loaded. */
export function wasmMemoryBytes(): number | null { return mem ? mem.buffer.byteLength : null; }

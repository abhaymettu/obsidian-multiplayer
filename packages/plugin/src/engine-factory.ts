// In-thread engine (SPEC 14), for the Web Guest: one note, one page, no Worker. Loaded on first use, so Loro's
// WASM compiles when a share opens and never at page load. The plugin runs core in a Worker (engine-worker.ts).
import type { Engine, EngineOptions } from "./api";

export async function createEngine(o: EngineOptions): Promise<Engine> {
  const core = await import("@obsidian-mp/core");
  return core.createEngine(o);
}

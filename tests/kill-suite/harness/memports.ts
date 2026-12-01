// Memory KeyPort and StorePort (with an injectable failure mode for FM-13).
import type { KeyPort, StorePort } from "@obsidian-mp/core";
export class MemKeys implements KeyPort {
  m = new Map<string, Uint8Array>();
  async get(n: string) { return this.m.get(n)?.slice() ?? null; }
  async set(n: string, v: Uint8Array) { this.m.set(n, v.slice()); }
}
export class MemStore implements StorePort {
  m = new Map<string, Uint8Array>();
  /** When > 0, the next N operations throw InvalidStateError until reopen() (FM-13). */
  failNext = 0;
  closed = false;
  reopens = 0;
  private gate() {
    if (this.closed || this.failNext > 0) { if (this.failNext > 0) this.failNext--; this.closed = true; const e = new Error("The database connection is closing."); e.name = "InvalidStateError"; throw e; }
  }
  async get(s: string, k: string) { this.gate(); return this.m.get(s + "\u0000" + k)?.slice() ?? null; }
  async put(s: string, k: string, v: Uint8Array) { this.gate(); this.m.set(s + "\u0000" + k, v.slice()); }
  async del(s: string, k: string) { this.gate(); this.m.delete(s + "\u0000" + k); }
  async reopen() { this.closed = false; this.reopens++; }
  keys(s: string): string[] { const p = s + "\u0000"; return [...this.m.keys()].filter((k) => k.startsWith(p)).map((k) => k.slice(p.length)); }
}

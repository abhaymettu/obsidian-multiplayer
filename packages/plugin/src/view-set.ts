// Open editors tracked by the proposals extension. Pure, so the plugin tests run it.
/** P2-1: the open editors, each removed when its view goes; `tick` runs every second only while one is open */
type Timers = { set(f: () => void, ms: number): number; clear(id: number): void };
export class ViewSet<V> {
  private readonly views = new Set<V>();
  private timer: number | null = null;
  private readonly tick: () => void;
  private readonly t: Timers;
  constructor(tick: () => void, t: Timers = { set: (f, ms) => window.setInterval(f, ms), clear: (id) => window.clearInterval(id) }) { this.tick = tick; this.t = t; }
  get size(): number { return this.views.size; }
  has(v: V): boolean { return this.views.has(v); }
  [Symbol.iterator](): Iterator<V> { return this.views[Symbol.iterator](); }
  add(v: V): void { this.views.add(v); if (this.timer === null) this.timer = this.t.set(this.tick, 1000); }
  remove(v: V): void { this.views.delete(v); if (!this.views.size) this.stop(); }
  clear(): void { this.views.clear(); this.stop(); }
  private stop(): void { if (this.timer !== null) { this.t.clear(this.timer); this.timer = null; } }
}

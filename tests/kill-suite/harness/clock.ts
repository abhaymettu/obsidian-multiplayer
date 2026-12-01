// Monotonic fake clock implementing ClockPort. advance() fires due timers in order and drains microtasks.
import type { ClockPort } from "@obsidian-mp/core";
export class FakeClock implements ClockPort {
  t: number;
  private seq = 0;
  private timers = new Map<number, { at: number; f: () => void; s: number }>();
  constructor(start = 1764460800000) { this.t = start; }
  now(): number { return this.t; }
  setTimeout(f: () => void, ms: number): unknown { const id = ++this.seq; this.timers.set(id, { at: this.t + Math.max(0, ms), f, s: id }); return id; }
  clearTimeout(h: unknown): void { this.timers.delete(h as number); }
  pending(): number { return this.timers.size; }
  async flush(): Promise<void> { for (let i = 0; i < 50; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); for (let i = 0; i < 50; i++) await Promise.resolve(); }
  /** Advance fake time by ms, firing timers in time order with microtask drains between them. */
  async advance(ms: number, step = 50): Promise<void> {
    const end = this.t + ms;
    await this.flush();
    while (true) {
      let next: { id: number; at: number; s: number } | null = null;
      for (const [id, x] of this.timers) if (x.at <= end && (!next || x.at < next.at || (x.at === next.at && x.s < next.s))) next = { id, at: x.at, s: x.s };
      if (!next) break;
      const due = next.at;
      while (this.t + step < due) { this.t += step; await this.flush(); }
      this.t = Math.max(this.t, due);
      const x = this.timers.get(next.id); this.timers.delete(next.id);
      x?.f();
      await this.flush();
    }
    this.t = end;
    await this.flush();
  }
}

/** Wall clock for scenarios that run over real sockets (relay:mem over ws, or the Rust relay via OBRE1_RELAY_URL). */
export class RealClock {
  now(): number { return Date.now(); }
  setTimeout(f: () => void, ms: number): unknown { return setTimeout(f, ms); }
  clearTimeout(h: unknown): void { clearTimeout(h as ReturnType<typeof setTimeout>); }
}

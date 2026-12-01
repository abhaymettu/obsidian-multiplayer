// A process boundary for one engine instance: crash() makes every port it was handed inert at once (timers never
// fire, store/disk/keys/transport calls never settle, watch events stop), so a test can model a hard kill (a crashed
// app or a terminated Worker) with nothing persisted after that instant.
import type { ClockPort, DiskPort } from "@obsidian-mp/core";
export class Gate {
  dead = false;
  crash() { this.dead = true; }
  clock(c: ClockPort): ClockPort {
    return { now: () => c.now(), setTimeout: (f, ms) => c.setTimeout(() => { if (!this.dead) f(); }, ms), clearTimeout: (h) => c.clearTimeout(h) };
  }
  port<T extends object>(p: T): T {
    return new Proxy(p, {
      get: (t, k) => {
        const v = (t as Record<string | symbol, unknown>)[k];
        if (typeof v !== "function") return v;
        if (k === "watch") return (cb: Parameters<DiskPort["watch"]>[0]) => (v as DiskPort["watch"]).call(t, (ev) => { if (!this.dead) cb(ev); });
        return (...a: unknown[]) => (this.dead ? new Promise(() => undefined) : (v as (...x: unknown[]) => unknown).apply(t, a));
      },
    });
  }
}

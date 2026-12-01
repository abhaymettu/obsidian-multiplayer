// SPEC 4.3 item 5: the 300 ms decode watchdog times the Worker's import, not the UI thread. When the UI thread is busy
// for longer than 300 ms after an import starts, the Worker's "import done" message is already queued when the timer
// comes due (Node runs due timers before the poll phase that delivers it). An honest op must not be quarantined.
// Found by burst-ws.test.ts against the Rust relay (5 writer processes at 100 ops/s): a quarantined honest op left
// 224 tokens that depend on it unimported.
import { describe, expect, it } from "vitest";
import { createWorkerEngine, type WorkerHandle } from "@obsidian-mp/core/worker";
import type { BoundDoc, EngineEvent } from "@obsidian-mp/core";
import { RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, MemEditor, cryptoRng, nodeWorkerSpawner, type FakeClock } from "../harness/index.js";

const type = (ed: MemEditor, b: BoundDoc, from: number, insert: string) => { ed.doc = ed.doc.slice(0, from) + insert + ed.doc.slice(from); b.local([{ from, to: from, insert }]); };
const until = async (f: () => boolean, ms = 5000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 10)); } return true; };
const busy = (ms: number) => { const t = Date.now(); while (Date.now() - t < ms) { /* the UI thread is stuck in other work */ } };

describe("decode watchdog under a busy UI thread", () => {
  it("an import that finished while the UI thread was blocked 400 ms is not quarantined", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const a = makePeer(relay, clock as unknown as FakeClock, 1201, { name: "Alice", random: cryptoRng });
    const w = nodeWorkerSpawner();
    let blockNext = false, blocked = 0;
    const spawn = (): WorkerHandle => {
      const h = w.spawn();
      return { post: (m) => h.post(m), terminate: () => h.terminate(), onMessage: (cb) => h.onMessage((m) => {
        cb(m);
        const x = m as { k?: string; m?: string };
        if (blockNext && x.k === "e" && x.m === "imp") { blockNext = false; blocked++; setImmediate(() => busy(400)); }
      }) };
    };
    const bob = createWorkerEngine({ spawn, transport: new MemTransport(relay), keys: new MemKeys(), store: new MemStore(), clock, random: cryptoRng, platform: "desktop", relayUrl: "ws://relay", deviceName: "Bob" });
    const bev: EngineEvent[] = []; bob.on("alert", (x) => bev.push(x));
    try {
      const sa = await a.engine.createShare("n/wd.md", "note");
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/wd.md", ea);
      type(ea, ba, 0, "hello");
      const sb = await bob.mountShare(await sa.makeLink(3), "m/wd.md");
      const eb = new MemEditor(new Uint8Array(16)); await sb.bind("m/wd.md", eb);
      expect(await until(() => eb.text() === "hello")).toBe(true);
      for (let i = 0; i < 3; i++) {
        blockNext = true;
        type(ea, ba, ea.doc.length, ` w${i}`);
        expect(await until(() => eb.text() === ea.text())).toBe(true);
      }
      expect(blocked).toBe(3);
      expect(bev).toEqual([]);
      expect(w.spawned()).toBe(1);
    } finally { await bob.dispose(); await a.engine.dispose(); }
  }, 30_000);
});

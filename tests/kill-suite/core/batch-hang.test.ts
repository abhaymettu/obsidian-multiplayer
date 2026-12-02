// SPEC 4.3 item 5 with 4.4 catch-up batching: a decode that hangs inside a catch-up importBatch names no single op.
// The watchdog kills the Worker, the engine respawns it with batching off, the one-by-one replay hangs on the bad op,
// which is quarantined alone at its second expiry (the first is a retry); every honest op of the batch lands. One
// alert, four Worker generations.
// The respawned Worker rebinds the editor while catch-up runs, so the ops can land in the doc's cold pending list and
// decode at hydration: that deferred import runs under the same watchdog and skips quarantined ops.
import { describe, expect, it } from "vitest";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import type { BoundDoc, EngineEvent } from "@obsidian-mp/core";
import { FakeClock, RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, MemEditor, cryptoRng, nodeWorkerSpawner } from "../harness/index.js";

const type = (ed: MemEditor, b: BoundDoc, from: number, to: number, insert: string) => { ed.doc = ed.doc.slice(0, from) + insert + ed.doc.slice(to); b.local([{ from, to, insert }]); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(10); } return false; }
const alertsOf = (ev: EngineEvent[]) => ev.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string } }).alert);

describe("hang inside a catch-up batch", () => {
  it("respawn with batching off, the bad op quarantined alone, 30 honest ops land", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const a = makePeer(relay, clock as unknown as FakeClock, 1201, { name: "Alice", random: cryptoRng });
    const MARK = "XBATCHHANGX-41c9";
    const w = nodeWorkerSpawner({ hangMarker: MARK });
    const t = new MemTransport(relay), store = new MemStore();
    const bob = createWorkerEngine({ spawn: w.spawn, transport: t, keys: new MemKeys(), store, clock, random: cryptoRng, platform: "desktop", relayUrl: "ws://relay", deviceName: "Bob" });
    const bev: EngineEvent[] = []; bob.on("alert", (x) => bev.push(x));
    try {
      const sa = await a.engine.createShare("n/b.md", "note");
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/b.md", ea);
      type(ea, ba, 0, 0, "base\n");
      const sb = await bob.mountShare(await sa.makeLink(3), "m/b.md");
      const eb = new MemEditor(new Uint8Array(16)); await sb.bind("m/b.md", eb);
      expect(await until(() => eb.text() === "base\n")).toBe(true);
      expect(w.spawned()).toBe(1);
      // Bob drops off; Alice writes 30 honest edits, then one whose update carries the hang marker
      t.offline = true; for (const s of [...t.sockets]) s.close(1001);
      await sleep(100);
      for (let i = 1; i <= 30; i++) { type(ea, ba, ea.doc.length, ea.doc.length, `line ${i}\n`); await sleep(5); }
      await sleep(100);
      const honest = ea.doc;
      type(ea, ba, ea.doc.length, ea.doc.length, `${MARK}\n`);
      await sleep(200);
      t.offline = false;
      expect(await until(() => eb.text() === honest && w.spawned() === 4 && sb.state === "live", 20000), `text ${JSON.stringify(eb.text().slice(-40))}, spawned ${w.spawned()}, alerts ${JSON.stringify(alertsOf(bev))}`).toBe(true);
      await sleep(400);
      expect(eb.text()).toBe(honest);
      expect(alertsOf(bev).map((x) => x.code)).toEqual(["ERR_DECODE_QUARANTINED"]);
      expect((await store.get("quarantine", sb.roomIdB64u))!.length).toBe(32);
      expect(w.spawned()).toBe(4);
    } finally {
      await bob.dispose?.(); await a.engine.dispose?.();
      for (const th of w.threads) await th.terminate();
    }
  }, 60000);
});

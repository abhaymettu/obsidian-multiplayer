// SPEC 4.3 item 5 on a checkpoint: a writer's checkpoint whose snapshot hangs the decoder. A joiner keeps a checkpoint
// doc it has not opened cold, and decodes it when the editor binds. Before: that deferred import named no op, so it ran
// outside the 300 ms watchdog and the Worker spun forever with no alert (Bob "live", 1 Worker, empty note). After: a
// checkpoint doc is watched and quarantined under sha256(checkpoint_id || doc_id) at its second expiry (the first is a
// retry); two respawns, and the respawned Worker, served the same checkpoint, detaches the share rather than run
// without the checkpoint's state.
import { describe, expect, it } from "vitest";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import type { BoundDoc, EngineEvent } from "@obsidian-mp/core";
import { FakeClock, RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, MemEditor, cryptoRng, nodeWorkerSpawner } from "../harness/index.js";

type Room = { commitCheckpoint(): Promise<boolean>; o: { compactSeqs?: number } };
const type = (ed: MemEditor, b: BoundDoc, s: string) => { const at = ed.doc.length; ed.doc += s; b.local([{ from: at, to: at, insert: s }]); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(10); } return false; }
const alertsOf = (ev: EngineEvent[]) => ev.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string } }).alert.code);
const detailsOf = (ev: EngineEvent[]) => ev.filter((e) => e.type === "alert").map((e) => { const a = (e as { alert: { code: string; detail?: string } }).alert; return `${a.code}: ${a.detail ?? ""}`; });

describe("hang inside a checkpoint import", () => {
  it("quarantined under the checkpoint doc key: one alert, one respawn, no loop", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const a = makePeer(relay, clock as unknown as FakeClock, 1301, { name: "Alice", random: cryptoRng });
    const MARK = "XCKPTHANGX-7d21";
    const w = nodeWorkerSpawner({ hangMarker: MARK });
    const bob = createWorkerEngine({ spawn: w.spawn, transport: new MemTransport(relay), keys: new MemKeys(), store: new MemStore(), clock, random: cryptoRng, platform: "desktop", relayUrl: "ws://relay", deviceName: "Bob" });
    const bev: EngineEvent[] = []; bob.on("alert", (x) => bev.push(x)); bob.on("status", (x) => bev.push(x));
    try {
      const sa = await a.engine.createShare("n/c.md", "note");
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/c.md", ea);
      type(ea, ba, `base ${MARK}\n`);
      await sleep(300);
      const ra = (sa as unknown as { room: Room }).room;
      ra.o.compactSeqs = 1; expect(await ra.commitCheckpoint()).toBe(true); ra.o.compactSeqs = 1e9;
      await sleep(300);
      const sb = await bob.mountShare(await sa.makeLink(3), "m/c.md").catch(() => null);
      const eb = new MemEditor(new Uint8Array(16));
      if (sb) await Promise.race([sb.bind("m/c.md", eb).catch(() => undefined), sleep(3000)]);
      expect(await until(() => alertsOf(bev).includes("ERR_DECODE_QUARANTINED"), 10000), `alerts ${JSON.stringify(detailsOf(bev))}, spawned ${w.spawned()}, state ${sb?.state}, text ${JSON.stringify(eb.text())}`).toBe(true);
      await sleep(4000);                                        // a loop would respawn every ~300 ms
      expect(w.spawned(), `spawned ${w.spawned()}`).toBeLessThanOrEqual(3);
      // the watchdog's alert, plus the detach alert when the respawned Worker is served the same checkpoint again
      const n = alertsOf(bev).filter((c) => c === "ERR_DECODE_QUARANTINED").length;
      expect(n).toBeGreaterThanOrEqual(1); expect(n).toBeLessThanOrEqual(2);
      expect(eb.text()).not.toContain(MARK);
    } finally {
      await bob.dispose?.(); await a.engine.dispose?.();
      for (const th of w.threads) await th.terminate();
    }
  }, 60000);
});

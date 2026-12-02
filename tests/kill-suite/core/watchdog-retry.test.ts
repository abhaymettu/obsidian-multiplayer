// SPEC 4.3 item 5: a watchdog expiry on an op the Worker has not stalled on before kills and respawns the Worker but
// does not quarantine: the respawned Worker imports the op again, and only a second expiry on the same op hash (or a
// WASM trap) quarantines it. A thread starved of CPU for 300 ms (a loaded CI runner, a throttled phone) is not a decode
// bomb, and a quarantine is permanent: the device never converges on that note again, and a quarantined checkpoint
// detaches the share (dev#2: CI runs 46817752379, 46839011448 quarantined an honest HeavyLog op).
// The fault: the first Worker generation spins on any import holding the marker; the second imports it normally.
import { describe, expect, it } from "vitest";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import type { BoundDoc, EngineEvent } from "@obsidian-mp/core";
import { RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, MemEditor, cryptoRng, nodeWorkerSpawner, type FakeClock } from "../harness/index.js";

const type = (ed: MemEditor, b: BoundDoc, from: number, insert: string) => { ed.doc = ed.doc.slice(0, from) + insert + ed.doc.slice(from); b.local([{ from, to: from, insert }]); };
const until = async (f: () => boolean, ms = 10000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 10)); } return true; };
const alertsOf = (ev: EngineEvent[]) => ev.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string } }).alert.code);

describe("decode watchdog: one stall is a retry, two are a quarantine", () => {
  it("an honest op that stalls past 300 ms in one Worker generation lands after the respawn, with no quarantine or alert", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const a = makePeer(relay, clock as unknown as FakeClock, 1301, { name: "Alice", random: cryptoRng });
    const MARK = "XSTALLX-41c2";
    const w = nodeWorkerSpawner({ hangMarker: MARK, hangGens: 1 });
    const store = new MemStore();
    const bob = createWorkerEngine({ spawn: w.spawn, transport: new MemTransport(relay), keys: new MemKeys(), store, clock, random: cryptoRng, platform: "desktop", relayUrl: "ws://relay", deviceName: "Bob" });
    const bev: EngineEvent[] = []; bob.on("alert", (x) => bev.push(x));
    try {
      const sa = await a.engine.createShare("n/r.md", "note");
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/r.md", ea);
      type(ea, ba, 0, "hello world");
      const sb = await bob.mountShare(await sa.makeLink(3), "m/r.md");
      const eb = new MemEditor(new Uint8Array(16)); await sb.bind("m/r.md", eb);
      expect(await until(() => eb.text() === "hello world")).toBe(true);
      expect(w.spawned()).toBe(1);
      type(ea, ba, 0, `${MARK} `);
      expect(await until(() => eb.text() === `${MARK} hello world`), `text ${JSON.stringify(eb.text())}, spawned ${w.spawned()}, alerts ${alertsOf(bev)}`).toBe(true);
      expect(w.spawned()).toBe(2);
      expect(alertsOf(bev)).toEqual([]);
      expect(await store.get("quarantine", sb.roomIdB64u)).toBeFalsy();
      type(ea, ba, ea.text().length, "!");
      expect(await until(() => eb.text() === `${MARK} hello world!`)).toBe(true);
    } finally {
      await bob.dispose?.(); await a.engine.dispose?.();
      for (const t of w.threads) await t.terminate();
    }
  }, 30000);
});

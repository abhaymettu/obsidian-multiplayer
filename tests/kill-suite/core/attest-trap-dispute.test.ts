// SPEC 4.3 item 5, "a quarantined attest snapshot is a DISPUTE" (design-gate C17 on cee7ed5). Bob attests Alice's live
// checkpoint: its snapshot traps Bob's scratch decode, the Worker host quarantines sha256(snapshot) and respawns the
// Worker. Before: the live header and the attest were Worker memory, and the relay never sends a checkpoint notice
// again on reconnect, so the respawned Worker never disputed (relay: no vote from Bob). After: the attest in progress
// is persisted; the respawned Worker, once live, finds the snapshot quarantined and sends CHECKPOINT_DISPUTE.
// The marker is typed in two halves, so no live op holds it whole: only the checkpoint snapshot does.
import { describe, expect, it } from "vitest";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import type { BoundDoc, EngineEvent } from "@obsidian-mp/core";
import { FakeClock, RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, MemEditor, cryptoRng, nodeWorkerSpawner } from "../harness/index.js";

type Room = { commitCheckpoint(): Promise<boolean>; o: { compactSeqs?: number } };
const type = (ed: MemEditor, b: BoundDoc, s: string) => { const at = ed.doc.length; ed.doc += s; b.local([{ from: at, to: at, insert: s }]); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(10); } return false; }
const alertsOf = (ev: EngineEvent[]) => ev.filter((e) => e.type === "alert").map((e) => { const a = (e as { alert: { code: string; detail?: string } }).alert; return `${a.code}: ${a.detail ?? ""}`; });

describe("a live attest that traps ends in a DISPUTE after the respawn (C17)", () => {
  it("Bob's respawned Worker disputes the checkpoint whose snapshot trapped his attest decode", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const a = makePeer(relay, clock as unknown as FakeClock, 1701, { name: "Alice", random: cryptoRng });
    const w = nodeWorkerSpawner({ trapMarker: "XC17TRAPX", trapGens: 1 });
    const bob = createWorkerEngine({ spawn: w.spawn, transport: new MemTransport(relay), keys: new MemKeys(), store: new MemStore(), clock, random: cryptoRng, platform: "desktop", relayUrl: "ws://relay", deviceName: "Bob" });
    const bev: EngineEvent[] = []; bob.on("alert", (x) => bev.push(x));
    try {
      const sa = await a.engine.createShare("n/c.md", "note");
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/c.md", ea);
      type(ea, ba, "base\n");
      const sb = await bob.mountShare(await sa.makeLink(3), "m/c.md");
      const eb = new MemEditor(new Uint8Array(16)); await sb.bind("m/c.md", eb);
      expect(await until(() => eb.text() === "base\n")).toBe(true);
      type(ea, ba, "XC17T"); await sleep(200); type(ea, ba, "RAPX\n");
      expect(await until(() => eb.text() === "base\nXC17TRAPX\n")).toBe(true);
      expect(w.spawned()).toBe(1);
      await sleep(300);
      const ra = (sa as unknown as { room: Room }).room;
      ra.o.compactSeqs = 1; expect(await ra.commitCheckpoint()).toBe(true); ra.o.compactSeqs = 1e9;
      const room = [...relay.rooms.values()][0]!;
      const votes = () => [...(room.ckpts.get([...room.ckpts.keys()].at(-1)!)?.attests.values() ?? [])];
      expect(await until(() => w.spawned() >= 2), `spawned ${w.spawned()}, alerts ${JSON.stringify(alertsOf(bev))}`).toBe(true);
      expect(await until(() => votes().some((v) => v >= 2), 10000), `votes ${JSON.stringify(votes())}, spawned ${w.spawned()}, alerts ${JSON.stringify(alertsOf(bev))}`).toBe(true);
      expect(votes().filter((v) => v === 1)).toEqual([]);              // never an attest of the trapping snapshot
    } finally {
      await bob.dispose?.(); await a.engine.dispose?.();
      for (const th of w.threads) await th.terminate();
    }
  }, 60000);
});

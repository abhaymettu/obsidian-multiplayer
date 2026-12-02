// SPEC 4.3 item 5 (design-gate C18/C19/U2 on 6750caa): every remote decode in the Worker runs under the watchdog, the
// judge's scratch imports included. An agent author's entry is a barrier: it is judged against the accepted state by
// importing it into a shadow (readEntry -> fork.import, guardReusedOpIds -> scratch.import) before the real import.
// Fault 1: that judge import spins. Before: no watchdog armed, the Worker spins forever, no alert, Bob stops syncing.
// Fault 2: that judge import traps (WebAssembly.RuntimeError). Before: the trap was caught as an unreadable entry, the
// poisoned instance kept running, no alert. After: trap -> quarantine, ERR_DECODE_QUARANTINED, Worker respawned.
import { describe, expect, it } from "vitest";
import { createEngine, type BoundDoc, type EngineEvent } from "@obsidian-mp/core";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import { RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, MemEditor, cryptoRng, nodeWorkerSpawner, type FakeClock } from "../harness/index.js";

const type = (ed: MemEditor, b: BoundDoc, from: number, insert: string) => { ed.doc = ed.doc.slice(0, from) + insert + ed.doc.slice(from); b.local([{ from, to: from, insert }]); };
const until = async (f: () => boolean, ms = 15000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 10)); } return true; };
const alertsOf = (ev: EngineEvent[]) => ev.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string } }).alert.code);

async function world(seed: number, w: ReturnType<typeof nodeWorkerSpawner>) {
  const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
  const a = makePeer(relay, clock as unknown as FakeClock, seed, { name: "Alice", random: cryptoRng });
  const store = new MemStore();
  const bob = createWorkerEngine({ spawn: w.spawn, transport: new MemTransport(relay), keys: new MemKeys(), store, clock, random: cryptoRng, platform: "desktop", relayUrl: "ws://relay", deviceName: "Bob" });
  const bev: EngineEvent[] = []; bob.on("alert", (x) => bev.push(x));
  const sa = await a.engine.createShare("n/j.md", "note");
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/j.md", ea);
  type(ea, ba, 0, "hello world");
  const sb = await bob.mountShare(await sa.makeLink(3), "m/j.md");
  const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("m/j.md", eb);
  expect(await until(() => eb.text() === "hello world")).toBe(true);
  const k = await sa.makeAgentKey({ name: "Bot", slug: "bot" });
  const bot = createEngine({ transport: new MemTransport(relay), keys: new MemKeys(), store: new MemStore(), clock, random: cryptoRng, platform: "node", relayUrl: "ws://relay", deviceName: "Bot", agent: "bot" });
  const sg = await bot.mountShare(k.key, "agents/bot/j.md");
  const eg = new MemEditor(new Uint8Array(16)); const bg = await sg.bind("agents/bot/j.md", eg);
  expect(await until(() => eg.text() === "hello world")).toBe(true);
  const stop = async () => { await bob.dispose?.(); await bot.dispose?.(); await a.engine.dispose?.(); for (const t of w.threads) await t.terminate(); };
  return { a, sa, ea, ba, bob, bev, store, sb, eb, bb, eg, bg, stop };
}

describe("decode watchdog covers the judge's scratch imports (agent entries)", () => {
  it("an agent entry whose judge import spins in every Worker generation is quarantined and the Worker respawns", async () => {
    const MARK = "XJUDGEX-5d1e";
    const w = nodeWorkerSpawner({ hangMarker: MARK });
    const x = await world(1401, w);
    try {
      expect(w.spawned()).toBe(1);
      type(x.eg, x.bg, 0, `${MARK} `);
      expect(await until(() => alertsOf(x.bev).includes("ERR_DECODE_QUARANTINED")), `alerts ${alertsOf(x.bev)}, spawned ${w.spawned()}, bob ${JSON.stringify(x.eb.text())}`).toBe(true);
      expect(w.spawned()).toBeGreaterThanOrEqual(3);   // first expiry retries, second quarantines (4.3 item 5)
      expect((await x.store.get("quarantine", x.sb.roomIdB64u))?.length).toBe(32);
      // the Worker is alive and syncs: Bob's edit reaches Alice (Alice's later ops causally follow the quarantined one,
      // so they stay pending at Bob, as for any quarantined op)
      expect(x.eb.text()).toBe("hello world");
      type(x.eb, x.bb, x.eb.text().length, "!");
      expect(await until(() => x.ea.text() === `${MARK} hello world!`), `alice ${JSON.stringify(x.ea.text())}`).toBe(true);
    } finally { await x.stop(); }
  }, 60000);

  it("an agent entry whose judge import traps quarantines the op and respawns the Worker", async () => {
    const MARK = "XTRAPX-9b07";
    const w = nodeWorkerSpawner({ trapMarker: MARK });
    const x = await world(1402, w);
    try {
      type(x.eg, x.bg, 0, `${MARK} `);
      expect(await until(() => alertsOf(x.bev).includes("ERR_DECODE_QUARANTINED")), `alerts ${alertsOf(x.bev)}, spawned ${w.spawned()}`).toBe(true);
      expect(w.spawned()).toBe(2);
      expect((await x.store.get("quarantine", x.sb.roomIdB64u))?.length).toBe(32);
      expect(x.eb.text()).toBe("hello world");
      type(x.eb, x.bb, x.eb.text().length, "!");
      expect(await until(() => x.ea.text() === `${MARK} hello world!`), `alice ${JSON.stringify(x.ea.text())}`).toBe(true);
    } finally { await x.stop(); }
  }, 60000);
});

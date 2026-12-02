// SPEC 4.3 item 5 (dev#2, CI 46817752379 / 46817693936 KILL-05): the 300 ms decode watchdog times remote imports, and
// V8 compiles a WASM function on its first call, once per isolate (a fresh Worker compiles again). Without a warm-up,
// the first import of each kind in a Worker pays Loro's compile inside the watched window: 21 ms idle, 180 ms at
// load 16 on 8 vCPU, past 300 ms on a starved CI runner, where KILL-05 quarantined an honest HeavyLog op. Compiled,
// an op into a just-loaded 50,000-edit note takes 0.35 ms. The Worker runs warmLoro at init, before any watched import.
// Null control: the same first imports in cold processes (no warm-up), interleaved with the warm ones.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import type { BoundDoc } from "@obsidian-mp/core";
import { FakeClock, RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, MemEditor, cryptoRng, nodeWorkerSpawner } from "../harness/index.js";

const type = (ed: MemEditor, b: BoundDoc, from: number, to: number, insert: string) => { ed.doc = ed.doc.slice(0, from) + insert + ed.doc.slice(to); b.local([{ from, to, insert }]); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(10); } return false; }
const probe = (warm: boolean) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("../harness/warm-probe.mjs", import.meta.url)), warm ? "warm" : "cold"], { encoding: "utf8" })) as Record<string, number>;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe("decode watchdog: Loro's WASM compile stays out of the watched window (SPEC 4.3 item 5)", () => {
  it("after warmLoro, a fresh process's first merge, batch and tree imports cost under half of a cold process's", async () => {
    const cold: number[] = [], warm: number[] = [];
    for (let i = 0; i < 3; i++) for (const wm of [false, true]) {
      const m = probe(wm);
      (wm ? warm : cold).push(m.merge! + m.batch! + m.tree!);
    }
    console.log("warm-probe", JSON.stringify({ coldMs: cold.map((x) => +x.toFixed(1)), warmMs: warm.map((x) => +x.toFixed(1)) }));
    expect(median(warm)).toBeLessThanOrEqual(median(cold) / 2);
  }, 60000);

  it("the engine Worker warms at init, then a folder mount, a bound note, a concurrent merge and live ops raise no alert", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const a = makePeer(relay, clock as unknown as FakeClock, 1301, { name: "Alice", random: cryptoRng, platform: "desktop" });
    const w = nodeWorkerSpawner();
    const bob = createWorkerEngine({ spawn: w.spawn, transport: new MemTransport(relay), keys: new MemKeys(), store: new MemStore(), clock, random: cryptoRng, platform: "mobile", relayUrl: "ws://relay", deviceName: "Bob" });
    const alerts: string[] = [];
    bob.on("alert", (e) => { if (e.type === "alert") alerts.push(`${e.alert.code} ${e.alert.detail}`); });
    try {
      const sa = await a.engine.createShare("v/w", "folder");
      for (let i = 0; i < 20; i++) await sa.agentEdit(`v/w/n${i}.md`, [], { newText: `note ${i} `.repeat(40) }, "direct");
      const ea = new MemEditor(new Uint8Array(16));
      await sa.agentEdit("v/w/Log.md", [], { newText: "" }, "direct");
      const ba = await sa.bind("v/w/Log.md", ea);
      for (let i = 0; i < 300; i++) { const at = Math.floor((i * 7919) % (ea.text().length + 1)); type(ea, ba, at, at, "word "); if (i % 7 === 6) type(ea, ba, 0, 3, ""); }

      const sb = await bob.mountShare(await sa.makeLink(3), "m/w");
      expect(await until(() => sb.files().length === 21 && sb.state === "live")).toBe(true);
      const eb = new MemEditor(new Uint8Array(16));
      const bb = await sb.bind("m/w/Log.md", eb);
      expect(await until(() => eb.text() === ea.text())).toBe(true);
      type(eb, bb, 0, 0, "bob ");                                   // a local edit, so Alice's next ops merge concurrently
      for (let i = 0; i < 20; i++) { type(ea, ba, ea.text().length, ea.text().length, ` live${i}`); await sleep(15); }
      expect(await until(() => eb.text() === ea.text() && eb.text().startsWith("bob "))).toBe(true);
      await sa.agentEdit("v/w/n20.md", [], { newText: "a new note" }, "direct");   // a tree op into Bob's index doc
      expect(await until(() => sb.files().length === 22)).toBe(true);

      const s = (await bob.stats())!;
      console.log("warm-engine", JSON.stringify({ warmMs: +s.warmMs.toFixed(1), impMaxMs: +s.impMaxMs.toFixed(1), spawned: w.spawned(), alerts }));
      expect(s.warmMs).toBeGreaterThan(0);
      expect(s.impMaxMs).toBeGreaterThan(0);
      expect(s.impMaxMs).toBeLessThan(300);
      expect(alerts).toEqual([]);
      expect(w.spawned()).toBe(1);
    } finally { await bob.dispose(); await a.engine.dispose(); }
  }, 60000);
});

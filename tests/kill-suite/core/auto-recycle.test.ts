// SPEC 4.3 item 4 (design-gate U4 on 6750caa): the Worker recycles itself when Loro's memory.buffer.byteLength passes
// the platform threshold (24 MiB mobile); KILL-05 calls recycle() by hand to measure the post-recycle footprint, so this
// test covers the trigger. The threshold is lowered (recycleBytes) to fit one big hydrated note but not two: WASM memory
// never shrinks, so opening a second note after the first pushes it past, the Worker recycles, and the new Worker
// rehydrates only the bound note and stays under the threshold.
import { describe, expect, it } from "vitest";
import type { BoundDoc } from "@obsidian-mp/core";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import { RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, MemEditor, cryptoRng, nodeWorkerSpawner, type FakeClock } from "../harness/index.js";

const MiB = 1024 * 1024;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean | Promise<boolean>, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(25); } return false; };
const type = (ed: MemEditor, b: BoundDoc, at: number, s: string) => { ed.doc = ed.doc.slice(0, at) + s + ed.doc.slice(at); b.local([{ from: at, to: at, insert: s }]); };

describe("Worker recycle trigger (4.3 item 4)", () => {
  it("WASM past recycleBytes recycles the Worker; the new one holds only the bound note and stays under it", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const a = makePeer(relay, clock as unknown as FakeClock, 1501, { name: "Alice", random: cryptoRng, platform: "desktop" });
    const w = nodeWorkerSpawner();
    const recycleBytes = Number(process.env.AR_BYTES ?? 14 * MiB);
    const bob = createWorkerEngine({ spawn: w.spawn, transport: new MemTransport(relay), keys: new MemKeys(), store: new MemStore(), clock, random: cryptoRng, platform: "mobile", relayUrl: "ws://relay", deviceName: "Bob", recycleBytes });
    try {
      const sa = await a.engine.createShare("v", "folder");
      const big = (c: string) => Array.from({ length: 6000 }, (_, i) => `${c}${i} lorem ipsum dolor sit amet `).join("");
      for (const n of ["A", "B"]) { const ed = new MemEditor(new Uint8Array(16)); const b = await sa.bind(`v/${n}.md`, ed); for (let k = 0; k < 60; k++) type(ed, b, ed.doc.length, big(`${n}${k}-`).slice(0, 20000)); await sleep(50); b.unbind(); }
      const sb = await bob.mountShare(await sa.makeLink(3), "m");
      expect(await until(() => sb.files().length === 2)).toBe(true);
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sb.bind("m/A.md", ea);
      expect(await until(() => ea.text().length === 1200000)).toBe(true);
      const s1 = (await bob.stats())!;
      ba.unbind();
      const eb = new MemEditor(new Uint8Array(16)); await sb.bind("m/B.md", eb);
      const ok = await until(() => w.spawned() >= 2, 15000);
      const sx = ok ? null : await bob.stats();
      expect(ok, `now ${((sx?.mem ?? 0) / MiB).toFixed(2)} MiB hot ${sx?.docs?.hot} text ${eb.text().length}, spawned ${w.spawned()}, mem after A ${((s1.mem ?? 0) / MiB).toFixed(2)} MiB, threshold ${(recycleBytes / MiB).toFixed(2)}`).toBe(true);
      expect(await until(() => eb.text().length === 1200000)).toBe(true);
      await sleep(1000);
      let s2 = await bob.stats();
      for (let i = 0; i < 40 && !s2; i++) { await sleep(250); s2 = await bob.stats(); }
      if (!s2) throw new Error(`stats null; spawned ${w.spawned()}`);
      console.log(`[auto-recycle] ${JSON.stringify({ afterA: +((s1.mem ?? 0) / MiB).toFixed(2), afterRecycle: +((s2.mem ?? 0) / MiB).toFixed(2), hot: s2.docs?.hot, spawned: w.spawned() })}`);
      expect(s1.mem!).toBeLessThan(recycleBytes);
      expect(s2.mem!).toBeLessThanOrEqual(recycleBytes);
      expect(w.spawned()).toBe(2);
    } finally { await bob.dispose?.(); await a.engine.dispose?.(); for (const t of w.threads) await t.terminate(); }
  }, 90000);
});
